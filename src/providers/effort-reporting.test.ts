/**
 * Slice 3 — reasoning_effort reporting surface (runtime spec §5,
 * acceptance §9/§11): the CLI line format, MCP job `runtime_metadata`
 * (outer-layer exposure with protocol shapes unchanged, terminal-only
 * persistence, honest absence), and config → generation integration
 * through BOTH protocols against a local capture server.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { diagnoseReasoningEffort, formatEffortDiagnostic, type EffortDiagnostic } from '../models/catalog.js';
import { JobManager, jobToResult, type Job } from '../mcp/jobs.js';
import { FileJobStore } from '../persistence/stores.js';
import { deliberate, type DeliberationResult } from '../deliberation/protocol.js';
import { deliberateV2 } from '../consensus/protocol.js';
import type { ConsensusResultV2 } from '../consensus/types.js';
import type { ParticipantConfig, WitanConfig } from '../config/types.js';

// ---------------------------------------------------------------- format

describe('formatEffortDiagnostic (spec §5 line format)', () => {
  it('renders ok / invalid / unverified / unset exactly', () => {
    expect(formatEffortDiagnostic(diagnoseReasoningEffort('alice', 'openai-compatible', 'gpt-6.1-sol', 'xhigh')))
      .toBe('alice: xhigh → xhigh [ok]');
    // Canonical example 1: default-filled flash model turns ultra invalid.
    expect(formatEffortDiagnostic(diagnoseReasoningEffort('bob', 'gemini-api', 'gemini-3.8-flash', 'ultra')))
      .toBe('bob: ultra → omitted [invalid]');
    expect(formatEffortDiagnostic(diagnoseReasoningEffort('carol', 'openai-compatible', 'custom-x', 'max')))
      .toBe('carol: max → max [unverified]');
    expect(formatEffortDiagnostic(diagnoseReasoningEffort('dave', 'mock', 'mock', undefined)))
      .toBe('dave: unset → omitted [unset]');
  });
});

// ------------------------------------------------------------- jobToResult

const META: EffortDiagnostic[] = [
  Object.freeze({ participant: 'alice', transport: 'openai-compatible', model: 'gpt-6.1-sol', requested: 'xhigh', effective: 'xhigh', state: 'ok' }),
  Object.freeze({ participant: 'bob', transport: 'mock', model: 'mock', requested: null, effective: null, state: 'unset' }),
];

function v1Result(): DeliberationResult {
  return {
    topic: 't', status: 'completed', stages: [], participants: ['alice'], degraded: [],
    rounds: [], summaryMarkdown: '', summaryStatus: 'ok',
    verification: { status: 'passed', verifier: 'alice', issues: [], verifiedConclusion: 'c', rawText: '' },
    decision: { decider: 'alice', decidedBy: 'alice', conclusion: 'go', confidence: 'high', dissent: [], approvedActions: [], rawText: '' },
    actionItems: [], callsMade: 3, parseErrors: [],
  } as unknown as DeliberationResult;
}

describe('jobToResult runtime_metadata exposure (spec §5)', () => {
  // S4: quota_pools joins the outer layer next to runtime_metadata (same null semantics).
  const baseKeys = ['finished_at', 'job_id', 'progress', 'quota_pools', 'runtime_metadata', 'started_at', 'status'];

  it('v1: outer layer gains exactly runtime_metadata; protocol keys unchanged', () => {
    const job: Job = { id: 'j1', status: 'completed', startedAt: 't0', finishedAt: 't1', progress: [], result: v1Result(), runtime_metadata: META };
    const out = jobToResult(job);
    expect(Object.keys(out).sort()).toEqual([
      ...baseKeys, 'action_items', 'calls_made', 'conclusion', 'confidence', 'dissent',
      'gaps_block_conclusion', 'information_gaps',
      'parse_errors', 'participants', 'protocol', 'receipts', 'stages', 'topic', 'verification_status',
    ].sort());
    expect(out.runtime_metadata).toEqual(META);
    expect(out.quota_pools).toBeNull(); // job literal carries no settlement capture
    expect(out.conclusion).toBe('go');
  });

  it('v2: v2_result passes through by identity; protocol keys unchanged', () => {
    const v2 = { protocol_version: 2, status: 'completed', consensus_level: 'unanimous' } as unknown as ConsensusResultV2;
    const job: Job = { id: 'j2', status: 'completed', startedAt: 't0', finishedAt: 't1', progress: [], resultV2: v2, protocol: 'v2', runtime_metadata: META };
    const out = jobToResult(job);
    expect(Object.keys(out).sort()).toEqual([
      ...baseKeys, 'consensus_level', 'gaps_block_conclusion', 'information_gaps',
      'protocol', 'protocol_version', 'receipts', 'status_v2', 'v2_result',
    ].sort());
    expect(out.receipts).toEqual([]);
    expect(out.v2_result).toBe(v2); // byte-identical passthrough, not a copy
    expect(out.runtime_metadata).toEqual(META);
    expect(out.quota_pools).toBeNull(); // job literal carries no settlement capture
  });

  it('v1: gap fields pass through by value (flagged run)', () => {
    const gaps = [{ id: 'gap-1', question: 'QPS 上限是多少？', why_needed: '容量方案无法取舍' }];
    const job: Job = {
      id: 'j5', status: 'partial', startedAt: 't0', finishedAt: 't1', progress: [],
      result: { ...v1Result(), informationGaps: gaps, gapsBlockConclusion: true } as unknown as DeliberationResult,
    };
    const out = jobToResult(job);
    expect(out.information_gaps).toEqual(gaps);
    expect(out.gaps_block_conclusion).toBe(true);
  });

  it('v2: gap fields surface top-level and v2_result still passes through by identity', () => {
    const gaps = [{ id: 'gap-1', question: '预算多少？', why_needed: '方案成本未知' }];
    const v2 = {
      protocol_version: 2, status: 'completed', consensus_level: 'unanimous',
      informationGaps: gaps, gapsBlockConclusion: false,
    } as unknown as ConsensusResultV2;
    const out = jobToResult({
      id: 'j6', status: 'completed', startedAt: 't0', finishedAt: 't1', progress: [], resultV2: v2, protocol: 'v2',
    });
    expect(out.information_gaps).toEqual(gaps);
    expect(out.gaps_block_conclusion).toBe(false);
    expect(out.v2_result).toBe(v2);
  });

  it('unrecorded jobs expose null — never fabricated records', () => {
    const running: Job = { id: 'j3', status: 'running', startedAt: 't0', progress: [] };
    expect(jobToResult(running).runtime_metadata).toBeNull();
    expect(jobToResult(running).quota_pools).toBeNull();
    expect(Object.keys(jobToResult(running)).sort()).toEqual(baseKeys);
    const failed: Job = { id: 'j4', status: 'failed', startedAt: 't0', finishedAt: 't1', progress: [], error: 'boom' };
    const out = jobToResult(failed);
    expect(out.runtime_metadata).toBeNull();
    expect(out.quota_pools).toBeNull();
    expect(out.error).toBe('boom');
  });
});

// -------------------------------------------------------------- persistence

function waitTerminal(manager: JobManager, id: string, deadlineMs = 15000): Promise<Job> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + deadlineMs;
    const tick = () => {
      const job = manager.get(id);
      if (job && ['completed', 'partial', 'blocked', 'failed'].includes(job.status)) return resolve(job);
      if (Date.now() > deadline) return reject(new Error(`job ${id} did not reach a terminal state`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function mockCfg(participants: Record<string, ParticipantConfig>, roles: WitanConfig['roles']): WitanConfig {
  return { version: 1, participants, roles, deliberation: { max_rounds: 1 } };
}

describe('JobManager runtime_metadata persistence (acceptance §11)', () => {
  it('a terminal run persists its snapshot; a restarted manager reads it back identically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-jobs-'));
    const path = join(dir, 'jobs.json');
    const cfg = mockCfg(
      { a: { transport: 'mock' }, b: { transport: 'mock', reasoning_effort: 'high' } },
      { deliberators: ['a', 'b'], decider: 'a', summarizer: 'a', verifier: 'a' },
    );
    const first = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    const started = first.start({ question: 'persist my snapshot' });
    const finished = await waitTerminal(first, started.id);
    // b's value is invalid for mock:mock (verified-empty set): the
    // snapshot keeps the ORIGINAL request instead of degrading to unset.
    expect(finished.runtime_metadata).toEqual([
      { participant: 'a', transport: 'mock', model: 'mock', requested: null, effective: null, state: 'unset' },
      { participant: 'b', transport: 'mock', model: 'mock', requested: 'high', effective: null, state: 'invalid' },
    ]);
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { jobs: Record<string, unknown>[] };
    expect(raw.jobs.find((j) => j.id === started.id)?.runtime_metadata).toEqual(finished.runtime_metadata);

    const second = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    const restored = second.get(started.id);
    expect(restored?.runtime_metadata).toEqual(finished.runtime_metadata);
    expect(jobToResult(restored!).runtime_metadata).toEqual(finished.runtime_metadata);
  });

  it('blocked outcome: snapshot persists too (codex deliberator rejected by v1 admission)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-jobs-'));
    const path = join(dir, 'jobs.json');
    const cfg = mockCfg(
      { c: { transport: 'codex-cli' }, a: { transport: 'mock' } },
      { deliberators: ['c'], decider: 'a', summarizer: 'a', verifier: 'a' },
    );
    const first = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    const started = first.start({ question: 'blocked run' });
    const finished = await waitTerminal(first, started.id);
    expect(finished.status).toBe('blocked');
    expect(finished.runtime_metadata?.map((d) => d.participant)).toEqual(['c', 'a']);
    expect(finished.runtime_metadata?.[0]).toMatchObject({ transport: 'codex-cli', model: null, state: 'unset' });
    const second = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    expect(second.get(started.id)?.runtime_metadata).toEqual(finished.runtime_metadata);
  });

  it('a run that fails BEFORE preparation persists no snapshot and restores cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-jobs-'));
    const path = join(dir, 'jobs.json');
    const cfg = mockCfg(
      { a: { transport: 'mock' } },
      { deliberators: ['ghost'], decider: 'a', summarizer: 'a', verifier: 'a' },
    );
    const first = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    const started = first.start({ question: 'fail early' });
    const finished = await waitTerminal(first, started.id);
    expect(finished.status).toBe('failed');
    expect(finished.runtime_metadata).toBeUndefined();
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { jobs: Record<string, unknown>[] };
    const record = raw.jobs.find((j) => j.id === started.id)!;
    expect('runtime_metadata' in record).toBe(false); // absent on disk, not null-filled
    const second = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    expect(jobToResult(second.get(started.id)!).runtime_metadata).toBeNull();
  });

  it('pre-existing job records without the field load fine and report null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-jobs-'));
    const path = join(dir, 'jobs.json');
    writeFileSync(path, JSON.stringify({
      schema_version: 1,
      jobs: [{ id: 'old-1', status: 'completed', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z', progress: ['done'] }],
    }));
    const cfg = mockCfg({ a: { transport: 'mock' } }, { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' });
    const manager = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    const restored = manager.get('old-1');
    expect(restored).toBeDefined();
    expect(restored!.runtime_metadata).toBeUndefined();
    expect(jobToResult(restored!).runtime_metadata).toBeNull();
  });

  it('volatile mode (no job store): snapshot lives in memory only', async () => {
    const cfg = mockCfg(
      { a: { transport: 'mock' } },
      { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
    );
    const manager = new JobManager(() => cfg);
    const started = manager.start({ question: 'volatile run' });
    const finished = await waitTerminal(manager, started.id);
    expect(finished.runtime_metadata).toEqual([
      { participant: 'a', transport: 'mock', model: 'mock', requested: null, effective: null, state: 'unset' },
    ]);
    // No job store was configured for this manager: nothing was
    // persisted anywhere — the snapshot exists only in this memory.
  });
});

// ------------------------------------------------------- capture HTTP server

const json = (v: unknown) => '```json\n' + JSON.stringify(v) + '\n```';
const ACTION = { title: 'Do A', detail: 'Detail A', verification: 'Check A', owner: 'executor' };

const PROPOSALS: Record<string, { tag: string; direction: string; risk: string }> = {
  alice: { tag: 'SUMMARY-A', direction: '缓存优先方案', risk: '缓存穿透导致 DB 过载' },
  bob: { tag: 'SUMMARY-B', direction: '队列削峰方案', risk: '队列堆积延迟增高' },
  carol: { tag: 'SUMMARY-C', direction: '限流降级方案', risk: '限流阈值误伤正常流量' },
};
const BALLOT_ORDER: Record<string, [string, string]> = {
  alice: ['SUMMARY-B', 'SUMMARY-C'],
  bob: ['SUMMARY-A', 'SUMMARY-C'],
  carol: ['SUMMARY-A', 'SUMMARY-B'],
};

function proposalJson(tag: string, direction: string, riskText: string): string {
  return json({
    direction, proposal: `${direction}的详细方案正文。`, goal: '降低系统 P99 延迟',
    constraints: ['不丢失数据'], key_actions: ['部署', '验证'], numeric_conditions: ['TTL=60s'],
    applies_when: '读多写少', not_applies_when: '强一致场景', confidence: 'high',
    key_risks: [{ text: riskText, severity: 'major' }], summary: `${tag} ${direction}摘要。`,
  });
}

function ballotJson(text: string, who: string): string {
  const labelOf = (tag: string): string => {
    const parts = text.split(/--- 方案 (\S+) ---/);
    for (let i = 1; i + 1 < parts.length; i += 2) {
      if (parts[i + 1].includes(tag)) return parts[i];
    }
    throw new Error(`label not found for ${tag}`);
  };
  const [firstTag, secondTag] = BALLOT_ORDER[who];
  const first = labelOf(firstTag);
  const second = labelOf(secondTag);
  return json({
    ranked: [first, second],
    scores: { [first]: 9, [second]: 7 },
    reasons: { [first]: '最符合目标', [second]: '备选可行' },
    reason: '按目标匹配度排序',
  });
}

interface Captured { path: string; body: Record<string, unknown> }

interface CaptureServer {
  port: number;
  captured: Captured[];
  unmatched: string[];
  close(): Promise<void>;
}

async function startCaptureServer(opts: { delayMs?: number } = {}): Promise<CaptureServer> {
  const captured: Captured[] = [];
  const unmatched: string[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method === 'GET') {
      // Availability probe: 404 = soft admit (pattern from slice 1/2 tests).
      res.writeHead(404, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: { message: 'not found', type: 'invalid_request_error' } }));
      return;
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      void (async () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        captured.push({ path: req.url ?? '', body });
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        const who = (req.url ?? '').split('/')[1] ?? '';
        const messages = (body.messages as { content: string }[]) ?? [];
        const text = messages.map((m) => m.content).join('\n');
        let content: string;
        if (text.includes('[witan-v2:phase-1-proposal]')) {
          const p = PROPOSALS[who];
          content = p ? proposalJson(p.tag, p.direction, p.risk) : '{}';
          if (!p) unmatched.push(`phase-1:${who}`);
        } else if (text.includes('[witan-v2:phase-2-ballot]')) {
          content = ballotJson(text, who);
        } else if (text.includes('[witan-v2:phase-4-advocate]')) {
          content = json({
            direction: '缓存优先方案',
            action_items: [
              { id: 'a-01', text: '网关部署本地缓存', owner: 'executor', risk_refs: [] },
              { id: 'a-02', text: '配置 TTL 60s 与穿透保护', owner: 'executor', risk_refs: ['r-p-01-1'] },
            ],
            risk_handling: [{ risk_id: 'r-p-01-1', handling: '布隆过滤器拦截非法 key', linked_actions: ['a-02'] }],
            residual_risks: [],
          });
        } else if (text.includes('[witan-v2:phase-4-critic]')) {
          content = json({ blocking_unresolved: [], new_risks: [], verdict: 'pass' });
        } else if (text.includes('[witan-v2:phase-6-confirm]')) {
          content = json({ vote: 'accept', risk_refs: [], new_risks: [] });
        } else if (who === 'dave') {
          content = json({ conclusion: 'Summary conclusion.', candidates: [ACTION] });
        } else if (who === 'eve') {
          content = json({ passed: true, issues: [], corrected_summary: 'Summary conclusion.' });
        } else if (who === 'carol') {
          content = json({ conclusion: 'Final conclusion.', confidence: 'high', dissent: [], approved_actions: [ACTION] });
        } else if (who === 'alice' || who === 'bob') {
          content = `${who} position statement.`;
        } else {
          unmatched.push(`unmatched:${req.url}`);
          content = '{}';
        }
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({
          id: 'x', object: 'chat.completion', created: 0, model: 'gpt-6.1-sol',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port, captured, unmatched,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

function httpParticipant(port: number, id: string, effort?: string): ParticipantConfig {
  return {
    transport: 'openai-compatible', model: 'gpt-6.1-sol', api_key: 'test-key',
    base_url: `http://127.0.0.1:${port}/${id}`,
    ...(effort !== undefined ? { reasoning_effort: effort } : {}),
  };
}

function bodiesFor(cap: CaptureServer, id: string): Record<string, unknown>[] {
  return cap.captured.filter((c) => c.path.startsWith(`/${id}/`)).map((c) => c.body);
}

// ------------------------------------------------------------- integration

describe('config → generation integration (acceptance §9)', () => {
  let cap: CaptureServer | undefined;
  afterEach(async () => { await cap?.close(); cap = undefined; });

  it('v1: admitted API transport carries each participant\u2019s resolved effort into real requests', async () => {
    cap = await startCaptureServer();
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        alice: httpParticipant(cap.port, 'alice', 'xhigh'),
        bob: httpParticipant(cap.port, 'bob'),
        carol: httpParticipant(cap.port, 'carol', 'max'),
        dave: httpParticipant(cap.port, 'dave'),
        eve: httpParticipant(cap.port, 'eve'),
      },
      roles: { deliberators: ['alice', 'bob'], decider: 'carol', summarizer: 'dave', verifier: 'eve' },
      deliberation: { max_rounds: 1 },
    };
    let snapshot: EffortDiagnostic[] | undefined;
    const result = await deliberate('Ship it?', cfg, { onEffortDiagnostics: (d) => { snapshot = d; } });
    expect(result.parseErrors).toEqual([]);
    expect(result.status).toBe('completed');
    expect(cap.unmatched).toEqual([]);

    expect(bodiesFor(cap, 'alice').length).toBeGreaterThan(0);
    for (const b of bodiesFor(cap, 'alice')) expect(b.reasoning_effort).toBe('xhigh');
    for (const b of bodiesFor(cap, 'carol')) expect(b.reasoning_effort).toBe('max');
    for (const b of bodiesFor(cap, 'bob')) expect('reasoning_effort' in b).toBe(false);
    for (const b of bodiesFor(cap, 'dave')) expect('reasoning_effort' in b).toBe(false);

    expect(snapshot?.map((d) => d.participant)).toEqual(['alice', 'bob', 'carol', 'dave', 'eve']);
    expect(snapshot?.find((d) => d.participant === 'alice')).toMatchObject({ requested: 'xhigh', effective: 'xhigh', state: 'ok' });
    expect(snapshot?.find((d) => d.participant === 'carol')).toMatchObject({ requested: 'max', effective: 'max', state: 'ok' });
    expect(snapshot?.find((d) => d.participant === 'bob')).toMatchObject({ requested: null, effective: null, state: 'unset' });

    // Native-shape regression (§11, round-1 P2): the REAL v1 result
    // carries exactly the pre-slice field set — not just the MCP
    // projection — and projecting it neither mutates nor re-shapes it.
    // S1 extends the set with summarizer + summaryReceipt (receipt ledger).
    expect(Object.keys(result).sort()).toEqual([
      'actionItems', 'callsMade', 'decision', 'degraded', 'finishedAt', 'gapsBlockConclusion',
      'informationGaps', 'parseErrors', 'participants', 'rounds', 'startedAt', 'stages',
      'status', 'summarizer', 'summaryMarkdown', 'summaryReceipt', 'summaryStatus', 'topic', 'verification',
    ].sort());
    const beforeV1 = JSON.stringify(result);
    const projectedV1 = jobToResult({
      id: 'shape-v1', status: 'completed', startedAt: result.startedAt, finishedAt: result.finishedAt,
      progress: [], result, runtime_metadata: snapshot,
    });
    expect(JSON.stringify(result)).toBe(beforeV1);
    expect(projectedV1.runtime_metadata).toEqual(snapshot);
  }, 30000);

  it('v2: admitted API transport carries the resolved effort through the consensus phases', async () => {
    cap = await startCaptureServer();
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        alice: httpParticipant(cap.port, 'alice', 'high'),
        bob: httpParticipant(cap.port, 'bob'),
        carol: httpParticipant(cap.port, 'carol'),
      },
      roles: { deliberators: ['alice', 'bob', 'carol'], decider: 'carol', summarizer: 'carol', verifier: 'bob' },
      consensus_v2: { K_select: 1, confirm_window_ms: 5000 },
    };
    let snapshot: EffortDiagnostic[] | undefined;
    const result = await deliberateV2('如何降低系统 P99 延迟？', cfg, { onEffortDiagnostics: (d) => { snapshot = d; } });
    expect(result.status).toBe('completed');
    expect(result.consensus_level).toBe('unanimous');
    expect(result.action_items).toHaveLength(2);
    expect(result.parseErrors).toEqual([]);
    expect(cap.unmatched).toEqual([]);

    // Native-shape regression (§11, round-1 P2): the REAL completed
    // v2 result carries the base fields, the completed-variant fields,
    // and `usage` (the attempt ledger UAA-L15 projects). `authorized`
    // is materialized on every completed result, null unless the
    // plurality_decider path set it. jobToResult leaves the object
    // untouched, by identity.
    expect(Object.keys(result).sort()).toEqual([
      'action_items', 'audit', 'authorized', 'callsMade', 'confidence', 'confirmation', 'consensus_level',
      'conclusion', 'decision_rationale', 'degraded', 'dissent', 'finishedAt', 'gapsBlockConclusion',
      'informationGaps', 'material_hash', 'material_version', 'parseErrors', 'participants', 'phases',
      'protocol_version', 'quorum', 'risks', 'selected_direction_id', 'startedAt', 'status', 'stop_reason',
      'tokenUsage', 'topic', 'usage',
    ].sort());
    const beforeV2 = JSON.stringify(result);
    const projectedV2 = jobToResult({
      id: 'shape-v2', status: 'completed', startedAt: result.startedAt, finishedAt: result.finishedAt,
      progress: [], resultV2: result, protocol: 'v2', runtime_metadata: snapshot,
    });
    expect(JSON.stringify(result)).toBe(beforeV2);
    expect(projectedV2.v2_result).toBe(result);

    expect(bodiesFor(cap, 'alice').length).toBeGreaterThan(0);
    for (const b of bodiesFor(cap, 'alice')) expect(b.reasoning_effort).toBe('high');
    for (const b of bodiesFor(cap, 'bob')) expect('reasoning_effort' in b).toBe(false);
    for (const b of bodiesFor(cap, 'carol')) expect('reasoning_effort' in b).toBe(false);

    expect(snapshot?.map((d) => d.participant)).toEqual(['alice', 'bob', 'carol']);
    expect(snapshot?.[0]).toMatchObject({ participant: 'alice', requested: 'high', effective: 'high', state: 'ok' });
  }, 60000);

  it('timeout outcome: the snapshot is readable on the job while it is still active (acceptance §11)', async () => {
    cap = await startCaptureServer({ delayMs: 300 });
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-jobs-'));
    const path = join(dir, 'jobs.json');
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        alice: httpParticipant(cap.port, 'alice', 'high'),
        bob: httpParticipant(cap.port, 'bob'),
        carol: httpParticipant(cap.port, 'carol'),
      },
      roles: { deliberators: ['alice', 'bob', 'carol'], decider: 'carol', summarizer: 'carol', verifier: 'bob' },
      consensus_v2: { K_select: 1, confirm_window_ms: 5000 },
    };
    const manager = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    const started = manager.start({ question: '如何降低系统 P99 延迟？', protocol: 'v2', max_duration_ms: 50 });

    // Poll until the job is in 'timeout' AND the preparation snapshot
    // is readable — the job must still be active at that moment.
    const deadline = Date.now() + 10000;
    let active: Job | undefined;
    for (;;) {
      const job = manager.get(started.id);
      if (job && job.status === 'timeout' && job.runtime_metadata) { active = job; break; }
      if (Date.now() > deadline) throw new Error('snapshot was not readable while the job was in timeout');
      await new Promise((r) => setTimeout(r, 10));
    }
    // Independent copy, taken NOW (round-1 P2): every later
    // comparison runs against this copy, never against the live job
    // object — a mid-run replacement of the snapshot would otherwise
    // compare the object with itself and pass silently.
    const frozenCopy = structuredClone(active.runtime_metadata);
    expect(frozenCopy?.map((d) => d.participant)).toEqual(['alice', 'bob', 'carol']);
    expect(frozenCopy?.[0]).toMatchObject({ requested: 'high', effective: 'high', state: 'ok' });
    expect(jobToResult(active).runtime_metadata).toEqual(frozenCopy);
    // The terminal-only persistence contract, observed WHILE ACTIVE:
    // the store must not contain this job at all yet. (A wrongful
    // mid-run write later overwritten by the terminal write would be
    // invisible to a post-hoc check — so the check happens now.)
    expect(new FileJobStore(path).load().map((j) => j.id)).not.toContain(started.id);
    if (existsSync(path)) {
      const rawNow = JSON.parse(readFileSync(path, 'utf8')) as { jobs: { id: string }[] };
      expect(rawNow.jobs.map((j) => j.id)).not.toContain(started.id);
    }
    // Still active after the disk check: the absence above was
    // observed against a genuinely non-terminal job, not a vacuous one.
    expect(manager.get(started.id)?.status).toBe('timeout');

    const finished = await waitTerminal(manager, started.id, 45000);
    expect(finished.status).toBe('completed');
    expect(finished.runtime_metadata).toEqual(frozenCopy);
    const rawDone = JSON.parse(readFileSync(path, 'utf8')) as { jobs: Record<string, unknown>[] };
    expect(rawDone.jobs.find((j) => j.id === started.id)?.runtime_metadata).toEqual(frozenCopy);
    const second = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    expect(second.get(started.id)?.runtime_metadata).toEqual(frozenCopy);
  }, 60000);

  it('§11 a job that fails AFTER preparation persists the frozen snapshot', async () => {
    const cap = await startCaptureServer({ delayMs: 300 });
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-fail-'));
    const path = join(dir, 'jobs.json');
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        alice: httpParticipant(cap.port, 'alice', 'xhigh'),
        bob: httpParticipant(cap.port, 'bob'),
        carol: httpParticipant(cap.port, 'carol', 'max'),
        dave: httpParticipant(cap.port, 'dave'),
        eve: httpParticipant(cap.port, 'eve'),
      },
      roles: { deliberators: ['alice', 'bob'], decider: 'carol', summarizer: 'dave', verifier: 'eve' },
      deliberation: { max_rounds: 1 },
    };
    const manager = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
    try {
      const started = manager.start({ question: '注定失败的问题', protocol: 'v1', effort: 'quick' });
      // Wait until the snapshot is frozen: preparation is complete,
      // generation is still in flight against the delayed server.
      const deadline = Date.now() + 10000;
      let frozen: EffortDiagnostic[] | undefined;
      for (;;) {
        const job = manager.get(started.id);
        if (job?.runtime_metadata) { frozen = structuredClone(job.runtime_metadata); break; }
        if (Date.now() > deadline) throw new Error('snapshot never froze');
        await new Promise((r) => setTimeout(r, 10));
      }
      if (!frozen) throw new Error('unreachable: snapshot loop exited without a snapshot');
      expect(frozen.map((d) => d.participant)).toEqual(['alice', 'bob', 'carol', 'dave', 'eve']);
      expect(frozen[0]).toMatchObject({ requested: 'xhigh', effective: 'xhigh', state: 'ok' });
      // Fail the job AFTER preparation: abort this job's own controller
      // (not a shutdown — item 4 slice 3 pauses shutdown-aborted runs
      // instead of failing them). The run throws with the snapshot
      // already frozen on the job. The terminal 'failed' record must
      // carry it to disk and back.
      manager['controllers'].get(started.id)?.abort(new Error('job aborted (injected)'));
      const finished = await waitTerminal(manager, started.id, 15000);
      expect(finished.status).toBe('failed');
      expect(finished.error).toMatch(/aborted/);
      expect(finished.runtime_metadata).toEqual(frozen);
      const raw = JSON.parse(readFileSync(path, 'utf8')) as { jobs: Record<string, unknown>[] };
      expect(raw.jobs.find((j) => j.id === started.id)?.runtime_metadata).toEqual(frozen);
      const second = new JobManager(() => cfg, { jobStore: new FileJobStore(path) });
      const restored = second.get(started.id);
      expect(restored?.status).toBe('failed');
      expect(restored?.runtime_metadata).toEqual(frozen);
      expect(jobToResult(restored!).runtime_metadata).toEqual(frozen);
    } finally {
      await cap.close();
    }
  }, 30000);
});
