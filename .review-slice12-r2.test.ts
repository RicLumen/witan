import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliberate } from './src/deliberation/protocol.js';
import { QuotaScheduler } from './src/deliberation/scheduler.js';
import { parseActionItems } from './src/deliberation/output.js';
import { MockProvider } from './src/providers/mock.js';
import { createProvider, resolveParticipants } from './src/providers/factory.js';
import { OpenAICompatibleProvider } from './src/providers/api/openai-compatible.js';
import { CodexCliProvider } from './src/providers/cli/codex.js';
import { ClaudeCodeProvider } from './src/providers/cli/claude-code.js';
import { loadConfig, validateConfig } from './src/config/loader.js';
import type { WitanConfig } from './src/config/types.js';
import { JobManager, jobToResult } from './src/mcp/jobs.js';
import { asRequest } from './src/mcp/server.js';

const fenced = (o: unknown) => '```json\n' + JSON.stringify(o) + '\n```';
const S = fenced({ conclusion: 'summary', candidates: [] });
const V = fenced({ passed: true, issues: [], corrected_summary: '' });
const D = fenced({ conclusion: 'approved', confidence: 'low', dissent: [], approved_actions: [] });
const cfg = (): WitanConfig => ({ version: 1, participants: Object.fromEntries(['a','b','s','v','d'].map(id => [id,{transport:'mock'}])), roles: {deliberators:['a','b'],summarizer:'s',verifier:'v',decider:'d'},deliberation:{max_rounds:3} });
function providers(extra: (id: string) => MockProvider | undefined = () => undefined) {
  const map = new Map<string, MockProvider>();
  return { map, createProvider: (id: string) => {
    const p = extra(id) ?? new MockProvider(id, id === 's' ? [S] : id === 'v' ? [V] : id === 'd' ? [D] : {replies:i=>`UNIQUE-${id}-R${i+1}`});
    map.set(id,p); return p;
  }};
}
const realImmediate = setImmediate;
async function flush() { for(let i=0;i<15;i++) await new Promise<void>(r=>realImmediate(r)); }
async function done(job: {status: string}) { for(let i=0;i<100;i++) { if(!['running','timeout'].includes(job.status))return; await flush(); } throw new Error('job did not finish'); }
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();});

describe('slice12 R2 regression coverage',()=>{
  it('S1 R01: explicit CLI controls and conservative tool policies',()=>{
    const c = new CodexCliProvider({name:'c',binary:'unused'}); const a = new ClaudeCodeProvider({name:'a',binary:'unused'});
    expect((c as any).cwd).not.toBe((a as any).cwd);
    expect((c as any).buildArgs()).toContain('read-only');
    expect((a as any).buildArgs()).toContain('--tools');
    expect((a as any).buildArgs()).toContain('--no-session-persistence');
    expect(c.toolPolicy).toBe('sandboxed');expect(a.toolPolicy).toBe('unknown');
    rmSync((c as any).cwd,{recursive:true,force:true});rmSync((a as any).cwd,{recursive:true,force:true});
  });
  it('S1 R02: three-round requests include own previous reply and exclude older rounds',async()=>{
    const p=providers();const r=await deliberate('TOPIC',cfg(),p);expect(r.status).toBe('completed');
    for(const id of ['a','b']) for(let round=0;round<3;round++) {
      const req=JSON.stringify(p.map.get(id)!.calls[round]);
      const markers=[...req.matchAll(/UNIQUE-(a|b)-R(\d)/g)];
      expect(markers).toHaveLength(round?2:0);
      for(const [,,n]of markers) expect(+n).toBe(round);
      if(round){
        expect(markers.map((m)=>m[1]).sort()).toEqual(['a','b']);
        expect(req).toContain('你自己上一轮');
      }
    }
  });
  it('S1 R03: availability succeeds, runtime 429 is recorded, and slow peer is awaited',async()=>{
    vi.useFakeTimers();
    let release!:()=>void;const gate=new Promise<void>(r=>release=r);let peerDone=false;
    const p=providers(id=>id==='a'?Object.assign(new MockProvider(id),{chat:async()=>{await gate;peerDone=true;return 'a';}}):id==='b'?Object.assign(new MockProvider(id),{chat:async()=>{throw new Error('429 quota exhausted');}}):undefined);
    const pending=deliberate('q',cfg(),p);await flush();expect(peerDone).toBe(false);release();await vi.runAllTimersAsync();const r=await pending;
    expect(peerDone).toBe(true);expect(r.status).toBe('partial');expect(r.rounds).toHaveLength(3);expect(r.rounds[0].responses[1].error).toMatch(/429/);
  });
  it.each(['s','v','d'])('S1 R03: runtime failure of role %s preserves rounds and partial result',async id=>{
    const p=providers(who=>who===id?new MockProvider(who,{failOnCall:new Set([0])}):undefined);
    const r=await deliberate('q',cfg(),p);expect(r.status).toBe('partial');expect(r.rounds).toHaveLength(3);
  });
  it.each(['s','v','d'])('S1 R04: preflight-unavailable role %s is handled explicitly',async id=>{
    const p=providers(who=>who===id?new MockProvider(who,{available:false}):who==='d'&&id==='s'?new MockProvider('d',[S,D]):undefined);
    const r=await deliberate('q',cfg(),p);
    if(id==='d'){expect(r.status).toBe('blocked');expect(r.callsMade).toBe(0);}
    if(id==='v')expect(r.verification.status).toBe('skipped');
    if(id==='s')expect(r.stages.find(x=>x.stage==='summarize')?.detail).toMatch(/fallback.*d/);
  });
  it('S1 R05: missing OpenAI and Gemini keys do not prevent a later mock from resolving',async()=>{
    const r=await resolveParticipants(['o','g','m'],{o:{transport:'openai-compatible',api_key:''},g:{transport:'gemini-api',api_key:''},m:{transport:'mock'}});
    expect(r.map(x=>x.status.reason)).toEqual(['no_auth','no_auth',undefined]);expect(r[2].status.available).toBe(true);
  });
  it('S1 R06 original single participant rpd=1 no longer makes six calls',async()=>{
    const c=cfg();c.roles={deliberators:['a'],summarizer:'a',verifier:'a',decider:'a'};c.participants.a.quota={rpm:1,rpd:1};
    const p=providers();const r=await deliberate('q',c,p);expect(r.callsMade).toBe(1);expect(r.status).toBe('blocked');
  });
  it('S1 R06: provider retries obey the request budget',async()=>{
    vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-19T12:00:00Z'));
    const p=new OpenAICompatibleProvider({name:'a',apiKey:'fake',model:'m'});let attempts=0;
    (p as any).client={chat:{completions:{create:async()=>{attempts++;if(attempts<3)throw Object.assign(new Error('429 rate limit'),{status:429});return {choices:[{message:{content:'ok'}}]};}}}};
    const s=new QuotaScheduler(1);const result=s.schedule('a',{rpd:1,rpm:1},()=>p.chat([{role:'user',content:'q'}]));
    const checked=expect(result).rejects.toThrow(/budget exhausted/);await vi.runAllTimersAsync();await checked;expect(attempts).toBe(1);expect(s.callsMade).toBe(1);
  });
  it('S1 R06: concurrent calls obey maxTotalCalls=1',async()=>{
    const s=new QuotaScheduler(1);let calls=0;
    const results=await Promise.allSettled(['a','b','c'].map(id=>s.schedule(id,undefined,async()=>++calls)));
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(calls).toBe(1);expect(s.callsMade).toBe(1);
  });
  it('S1 R06: explicitly grouped aliases share daily quota',async()=>{
    const s=new QuotaScheduler();let calls=0;await Promise.allSettled(['alias1','alias2'].map(id=>s.schedule(id,{rpd:1,group:'one-account'},async()=>++calls)));expect(calls).toBe(1);
  });
  it('S1 R07: rejected summary draft never appears in final approved actions',async()=>{
    const draft={title:'DELETE DATA',detail:'danger',owner:'executor',verification:'none'};
    const p=providers(id=>id==='s'?new MockProvider(id,[fenced({candidates:[draft]})]):id==='v'?new MockProvider(id,[fenced({passed:false,issues:['reject'],corrected_summary:'do not delete'})]):undefined);
    const r=await deliberate('q',cfg(),p);expect(r.verification.status).toBe('failed');expect(r.actionItems).toEqual([]);
  });
  it('S1 R08 original: negative wording and high elsewhere do not override structured fields; long raw text is retained',async()=>{
    const long='x'.repeat(2500)+'END';const p=providers(id=>id==='v'?new MockProvider(id,['不应标记为核验通过\n'+fenced({passed:false,issues:['error'],corrected_summary:''})]):id==='d'?new MockProvider(id,['high 风险已否决\n'+fenced({conclusion:long,confidence:'low',dissent:['unresolved'],approved_actions:[]})]):undefined);
    const r=await deliberate('q',cfg(),p);expect(r.verification.status).toBe('failed');expect(r.verification.issues).toEqual(['error']);expect(r.decision.confidence).toBe('low');expect(r.decision.dissent).toEqual(['unresolved']);expect(r.decision.conclusion).toBe(long);expect(r.decision.rawText).toContain(long);
  });
  it('S1 R08/R20: incomplete schemas produce partial output and explicit errors',async()=>{
    const p=providers(id=>id==='s'?new MockProvider(id,[fenced({})]):id==='v'?new MockProvider(id,[fenced({passed:true,issues:'there is a problem'})]):id==='d'?new MockProvider(id,[fenced({confidence:'high',dissent:'unresolved',approved_actions:null})]):undefined);
    const r=await deliberate('q',cfg(),p);expect(r.status).toBe('partial');expect(r.parseErrors.length).toBeGreaterThan(0);expect(r.decision.confidence).toBe('unknown');expect(r.decision.dissent.length).toBeGreaterThan(0);expect(r.actionItems).toEqual([]);expect(r.verification.status).toBe('unknown');
    const errors:string[]=[];expect(parseActionItems(undefined,errors,'x')).toEqual([]);expect(parseActionItems(null,errors,'x')).toEqual([]);expect(errors).toHaveLength(2);
  });
  it('S1 R09: Gemini custom endpoint is explicitly rejected',()=>{
    expect(()=>createProvider('g',{transport:'gemini-api',api_key:'fake',base_url:'https://example.invalid'})).toThrow(/does not support base_url/);
  });
  it('S1 R12: finite pseudonymity is declared; explicit self-identification still passes through',async()=>{
    const p=providers(id=>id==='b'?new MockProvider(id,['I am b']):undefined);await deliberate('q',cfg(),p);
    const cross = p.map.get('a')!.calls[1].messages[0].content;
    expect(cross).toMatch(/观点[A-Z]/);expect(cross).toContain('I am b');expect(cross).not.toContain('### b');
    const summary = p.map.get('s')!.calls[0].messages[0].content;
    expect(summary).toMatch(/### 观点[A-Z]/);expect(summary).not.toContain('### b');expect(summary).not.toContain('### a');
    expect(p.map.get('b')!.calls[0].systemPrompt).toContain('不要透露你是哪一个模型');
  });
  it('S1 R13: default-file missing, explicit-file present, and unset keys all expand correctly',()=>{
    const dir=mkdtempSync(join(tmpdir(),'witan-r2-config-'));const oldHome=process.env.HOME;const oldKey=process.env.GOOGLE_API_KEY;
    try{process.env.HOME=dir;process.env.GOOGLE_API_KEY='review-placeholder';expect(loadConfig().participants['gemini-free'].api_key).toBe('review-placeholder');
      const file=join(dir,'c.yaml');writeFileSync(file,'participants:\n  g:\n    transport: gemini-api\n    api_key: ${GOOGLE_API_KEY}\n');expect(loadConfig(file).participants.g.api_key).toBe('review-placeholder');
      delete process.env.GOOGLE_API_KEY;expect(loadConfig().participants['gemini-free'].api_key).toBe('');
    }finally{if(oldHome===undefined)delete process.env.HOME;else process.env.HOME=oldHome;if(oldKey===undefined)delete process.env.GOOGLE_API_KEY;else process.env.GOOGLE_API_KEY=oldKey;rmSync(dir,{recursive:true,force:true});}
  });
  it('S1 R14: explicit missing file fails',()=>expect(()=>loadConfig('/tmp/witan-review-definitely-not-present.yaml')).toThrow(/not found/));
  it.each([0,-1,NaN,Infinity])('S1 R15: validateConfig rejects bad max_rounds %s',n=>{const c=cfg();c.deliberation={max_rounds:n};expect(()=>validateConfig(c)).toThrow(/max_rounds/);});
  it('S1 R15: public kernel rejects zero rounds and duplicate IDs',async()=>{
    const c=cfg();c.deliberation={max_rounds:0};await expect(deliberate('q',c,providers())).rejects.toThrow(/max_rounds/);
    const d=cfg();d.deliberation={max_rounds:1};d.roles.deliberators=['a','a'];await expect(deliberate('q',d,providers())).rejects.toThrow(/Duplicate/);
  });
  it('S1 R15: invalid version, transport and empty YAML are rejected',()=>{
    const c=cfg();c.version=999;c.participants.a.transport='unknown-transport';expect(()=>validateConfig(c)).toThrow();
    const dir=mkdtempSync(join(tmpdir(),'witan-r2-empty-'));try{const file=join(dir,'empty.yaml');writeFileSync(file,'');expect(()=>loadConfig(file)).toThrow(/document/);}finally{rmSync(dir,{recursive:true,force:true});}
  });
  it('S1 R16: converge_early was removed from the schema and rounds default is not injected by CLI',()=>{
    const src=readFileSync('src/cli.ts','utf8');expect(src).toContain(".option('-r, --rounds <n>', 'debate rounds (overrides config)')");expect(readFileSync('src/config/types.ts','utf8')).not.toContain('converge_early');
  });
  it('S1 R17: Gemini availability lists models with no generation and declares unverified generation quota',async()=>{
    const fetcher=vi.fn(async(_input: string | URL | Request)=>new Response(JSON.stringify({models:[{name:'models/test'}]}),{status:200}));vi.stubGlobal('fetch',fetcher);
    const p=createProvider('g',{transport:'gemini-api',model:'test',api_key:'fake'});const s=await p.checkAvailability();expect(s.available).toBe(true);expect(s.detail).toMatch(/quota not verified/);expect(fetcher).toHaveBeenCalledTimes(1);expect(String(fetcher.mock.calls[0][0])).toMatch(/v1beta\/models\?key=/);
  });
  it('S1 R18: 403 and 404 model discovery are optional for chat',async()=>{
    const p=new OpenAICompatibleProvider({name:'o',apiKey:'fake',model:'m'});
    (p as any).client={models:{list:async()=>{throw Object.assign(new Error('404 not found'),{status:404});}},chat:{completions:{create:async()=>({choices:[{message:{content:'works'}}]})}}};
    expect((await p.checkAvailability()).available).toBe(true);expect(await p.chat([{role:'user',content:'q'}])).toBe('works');
    (p as any).client.models.list=async()=>{throw Object.assign(new Error('403 Forbidden: no model enumeration permission'),{status:403});};
    expect((await p.checkAvailability()).available).toBe(true);expect(await p.chat([{role:'user',content:'q'}])).toBe('works');
  });
  it('S1 R19: unsupported native protocols fail explicitly',()=>{for(const transport of ['anthropic-api','gemini-cli'])expect(()=>createProvider('x',{transport})).toThrow(/not implemented|not supported/);});
  it('S1 R20 original: invalid array members are dropped and reported, explicit [] remains valid',()=>{
    const e:string[]=[];expect(parseActionItems([null,42,'text',{}, {owner:'arbitrary-route',title:{}}],e,'x')).toEqual([]);expect(e.length).toBeGreaterThanOrEqual(5);const ok:string[]=[];expect(parseActionItems([],ok,'x')).toEqual([]);expect(ok).toEqual([]);
  });
  it('N01: corrected_summary preserves structured verifier issues in the decider request',async()=>{
    const p=providers(id=>id==='v'?new MockProvider(id,[fenced({passed:false,issues:['BLOCKING-ISSUE-ONLY-IN-ISSUES'],corrected_summary:'CORRECTED-SUMMARY'})]):undefined);
    const r=await deliberate('q',cfg(),p);expect(r.verification.issues).toEqual(['BLOCKING-ISSUE-ONLY-IN-ISSUES']);
    const request=p.map.get('d')!.calls[0].messages[0].content;expect(request).toContain('CORRECTED-SUMMARY');expect(request).toContain('BLOCKING-ISSUE-ONLY-IN-ISSUES');expect(request).toContain('核验状态：failed');
  });
});

describe('MCP first review exact lifecycle and multi-job scenarios',()=>{
  it('S2 R01/R05: max_duration aborts; timeout is finished and does not hold an active slot',async()=>{
    let release!:()=>void;const gate=new Promise<void>(r=>release=r);const original=MockProvider.prototype.chat;
    vi.spyOn(MockProvider.prototype,'chat').mockImplementation(async function(this: MockProvider,messages,system){if(messages[0]?.content.includes('HOLD'))await gate;return original.call(this,messages,system);});
    const manager=new JobManager(cfg);const slow=manager.start({question:'HOLD',effort:'quick',max_duration_ms:30});
    await new Promise(r=>setTimeout(r,400));
    expect(slow.status).toBe('timeout');
    expect(slow.finishedAt).toBeTruthy();
    expect(slow.result).toBeUndefined();
    release();
    await new Promise(r=>setTimeout(r,30));
    expect(slow.status).toBe('timeout');
    for(let i=0;i<105;i++){const job=manager.start({question:'fast '+i,effort:'quick'});await done(job);}
    expect((manager as any).jobs.size).toBe(100);
    expect(manager.get(slow.id)).toBeUndefined();
    let release2!:()=>void;const gate2=new Promise<void>(r=>release2=r);vi.mocked(MockProvider.prototype.chat).mockImplementation(async()=>{await gate2;return 'reply';});
    const jobs=Array.from({length:10},()=>manager.start({question:'slow'}));expect(()=>manager.start({question:'overflow'})).toThrow(/capacity/);release2();await Promise.all(jobs.map(done));expect((manager as any).jobs.size).toBe(100);
  });
  it('S2 R02: same participant quota persists across concurrent and subsequent jobs; calls_made stays per-job',async()=>{
    vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-19T12:00:00Z'));const times:number[]=[];
    const original=MockProvider.prototype.chat;vi.spyOn(MockProvider.prototype,'chat').mockImplementation(async function(this: MockProvider,messages,system){if(this.name==='a')times.push(Date.now());return original.call(this,messages,system);});
    const make=()=>{const c=cfg();c.roles.deliberators=['a'];c.participants.a.quota={rpm:60,rpd:2};return c;};const manager=new JobManager(make);
    const a=manager.start({question:'1',effort:'quick'}),b=manager.start({question:'2',effort:'quick'});await flush();await vi.advanceTimersByTimeAsync(1100);await done(a);await done(b);
    const c=manager.start({question:'3',effort:'quick'});await done(c);expect(times).toHaveLength(2);expect(times[1]-times[0]).toBeGreaterThanOrEqual(1000);expect(c.status).toBe('blocked');expect(a.result?.callsMade).toBe(4);expect(b.result?.callsMade).toBe(4);expect(c.result?.callsMade).toBe(0);expect(jobToResult(a).protocol).toBe('v1');
  });
  it('S2 R04/R07: malformed envelopes and explicit null IDs are rejected',()=>{
    for(const value of [null,42,'x',[],{},{jsonrpc:'1.0',method:'ping'},{jsonrpc:'2.0',method:'ping',id:{}},{jsonrpc:'2.0',method:'ping',params:[]}])expect(asRequest(value).ok).toBe(false);
    expect(asRequest({jsonrpc:'2.0',method:'ping',id:null}).ok).toBe(false);expect(asRequest({jsonrpc:'2.0',method:'ping',id:0}).ok).toBe(true);
  });
  it('S2 R06: invalid deliberate inputs are rejected synchronously; protocol default stays v1',()=>{
    for(const delta of [{effort:'toString'},{effort:'constructor'},{effort:'__proto__'},{context:42},{constraints:'abc'},{constraints:[{}]},{candidates:[{}]},{max_duration_ms:2147483648},{max_duration_ms:0},{max_duration_ms:-1},{max_duration_ms:NaN},{max_duration_ms:Infinity},{protocol:'v3'}])expect(()=>JobManager.validateArgs({question:'q',...delta})).toThrow();
    expect(JobManager.validateArgs({question:'q'}).protocol).toBe('v1');
  });
  it.each([['quick',1],['standard',2],['deep',3]] as const)('S2 R06: effort %s has %i rounds and preserves topic fields',async(effort,count)=>{
    const manager=new JobManager(cfg);const job=manager.start({question:'QUESTION',context:'CONTEXT',constraints:['CONSTRAINT'],candidates:[{label:'A',description:'DESC'}],effort});await done(job);expect(job.result?.rounds).toHaveLength(count);for(const marker of ['QUESTION','CONTEXT','CONSTRAINT','A: DESC'])expect(job.result?.topic).toContain(marker);
  });
});
