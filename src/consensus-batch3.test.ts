import { describe, it, expect } from 'vitest';
import { deliberateV2 } from './consensus/protocol.js';
import { AUTHORIZE_PROMPT, ADVOCATE_PROMPT, FIX_PROMPT } from './consensus/prompts.js';
import { MockProvider } from './providers/mock.js';
import type { ChatMessage } from './providers/types.js';
import type { WitanConfig } from './config/types.js';

const json = (v: unknown) => '```json\n' + JSON.stringify(v) + '\n```';

function scripted(handlers: Record<string, (msgs: ChatMessage[]) => string>) {
  return (_callIndex: number, messages: ChatMessage[]) => {
    const text = messages.map((m) => m.content).join('\n');
    for (const [marker, fn] of Object.entries(handlers)) {
      if (text.includes(marker)) return fn(messages);
    }
    throw new Error(`no scripted reply for prompt: ${text.slice(0, 160)}`);
  };
}

function combine(...fns: ((i: number, m: ChatMessage[]) => string)[]) {
  return (i: number, m: ChatMessage[]) => {
    for (const fn of fns) {
      try {
        return fn(i, m);
      } catch {
        // 不是这个 handler 的标记，试下一个
      }
    }
    throw new Error('no scripted reply matched');
  };
}

const proposalJson = (
  summaryTag: string,
  direction: string,
  riskText: string,
  opts: { goal?: string; numeric?: string; severity?: string } = {}
) =>
  json({
    direction,
    proposal: `${direction}的详细方案正文。`,
    goal: opts.goal ?? '降低系统 P99 延迟',
    constraints: ['不丢失数据'],
    key_actions: ['部署', '验证'],
    numeric_conditions: [opts.numeric ?? 'TTL=60s'],
    applies_when: '读多写少',
    not_applies_when: '强一致场景',
    confidence: 'high',
    key_risks: [{ text: riskText, severity: opts.severity ?? 'major' }],
    summary: `${summaryTag} ${direction}摘要。`,
  });

/** 从 prompt 的 --- 方案 X --- 块按 summary 标记解析标签并发票。 */
function ballotReply(ownTag: string, firstTag: string | null, secondTag: string | null) {
  return scripted({
    '[witan-v2:phase-2-ballot]': (messages) => {
      const text = messages.map((m) => m.content).join('\n');
      const labelOf = (tag: string): string => {
        const parts = text.split(/--- (\S+) ---/);
        for (let i = 1; i + 1 < parts.length; i += 2) {
          if (parts[i + 1].includes(tag)) return parts[i];
        }
        throw new Error(`label not found for ${tag}`);
      };
      if (firstTag === null) {
        // 弃权
        return json({ ranked: [], scores: {} });
      }
      const first = labelOf(firstTag);
      const own = labelOf(ownTag);
      if (first === own) throw new Error('mock voted for self');
      const ranked = [first];
      const scores: Record<string, number> = { [first]: 9 };
      if (secondTag) {
        const second = labelOf(secondTag);
        if (second === own) throw new Error('mock voted for self');
        ranked.push(second);
        scores[second] = 7;
      }
      return json({
        ranked,
        scores,
        reasons: { [first]: '最符合目标' },
        reason: '按目标匹配度排序',
      });
    },
  });
}

function baseConfig(extraV2: Record<string, unknown> = {}, extraParticipants?: Record<string, { transport: string }>): WitanConfig {
  return {
    version: 1,
    participants: {
      alice: { transport: 'mock' },
      bob: { transport: 'mock' },
      carol: { transport: 'mock' },
      ...(extraParticipants as Record<string, { transport: string }> | undefined),
    },
    roles: {
      deliberators: ['alice', 'bob', 'carol'],
      decider: 'carol',
      summarizer: 'carol',
      verifier: 'bob',
    },
    consensus_v2: { K_select: 1, confirm_window_ms: 5000, budget_cap_tokens: 1000000, ...extraV2 },
  };
}

/** 三人标准 proposal：alice→B,C；bob→A,C；carol→A,B（A=top1×2 获胜）。 */
function stdProposals() {
  return {
    alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A'),
    bob: proposalJson('SUMMARY-B', '队列削峰方案', '风险 B'),
    carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C'),
  };
}

function stdMocks(
  p1: Record<string, string>,
  overrides: Record<string, ((i: number, m: ChatMessage[]) => string)[]> = {}
) {
  const def = (id: string, own: string, f: string, s: string) =>
    combine(
      scripted({ '[witan-v2:phase-1-proposal]': () => p1[id] }),
      ballotReply(own, f, s),
      ...(overrides[id] ?? [])
    );
  const mocks: Record<string, MockProvider> = {
    alice: new MockProvider('alice', { replies: def('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
    bob: new MockProvider('bob', { replies: def('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
    carol: new MockProvider('carol', { replies: def('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
  };
  return mocks;
}

const marker = (phase: string) => `[witan-v2:${phase}]`;
const messageText = (messages: ChatMessage[]) => messages.map((m) => m.content).join('\n');
const riskId = 'r-p-01-1';
const blockerDescription = '缓存穿透导致 DB 过载';

function scenario(options: {
  confirmation?: unknown;
  reason?: unknown;
  authorize?: boolean;
  rounds?: number;
  blocker?: boolean;
  convergeEarly?: boolean;
} = {}) {
  const prompts: Record<string, string[]> = {};
  let advocates = 0;
  let reviews = 0;
  const draft = (text: string) => json({
    direction: '缓存优先方案',
    action_items: [{ id: 'a-01', text, owner: 'executor', risk_refs: options.blocker ? [riskId] : [] }],
    risk_handling: options.blocker
      ? [{ risk_id: riskId, handling: '过滤并限流', linked_actions: ['a-01'] }] : [],
    new_risks: [],
  });
  const handlers = (id: string) => scripted(Object.fromEntries(Object.entries({
    'phase-4-advocate': () => { advocates++; return draft(`advocate draft ${advocates}`); },
    'phase-4-fix': () => draft(`repaired actions round ${advocates}`),
    'phase-4-critic': () => {
      reviews++;
      const pass = !options.blocker || options.convergeEarly || reviews >= 4;
      return json({ verdict: pass ? 'pass' : 'needs_fix', blocking_unresolved: pass ? [] : [riskId], new_risks: [] });
    },
    'risk-disposition': () => json({ risk_decisions: [] }),
    'phase-6-confirm': () => json(options.confirmation ?? {
      vote: options.authorize && id !== 'bob' ? 'reject' : 'accept', risk_refs: [], new_risks: [],
      reason: options.authorize && id !== 'bob' ? '反对该行动包' : '确认该行动包可执行',
    }),
    'phase-6-authorize': () => json({ verdict: 'authorize', reason: options.reason }),
  }).map(([phase, reply]) => [marker(phase), (messages: ChatMessage[]) => {
    (prompts[phase] ??= []).push(messageText(messages));
    return reply();
  }])));
  const proposals = stdProposals();
  if (options.blocker) proposals.alice = proposalJson('SUMMARY-A', '缓存优先方案', blockerDescription, { severity: 'blocker' });
  const mocks = stdMocks(proposals, Object.fromEntries(['alice', 'bob', 'carol'].map((id) => [id, [handlers(id)]])));
  return {
    prompts,
    run: () => deliberateV2('降低延迟', baseConfig(options.rounds === undefined ? {} : { refine_rounds: options.rounds }), {
      createProvider: (id) => mocks[id],
    }),
  };
}

describe('batch 3: confirmation validation', () => {
  it.each([
    { vote: 'accept', risk_refs: ['r-nonexistent'], new_risks: [{ text: '', severity: 'bogus' }] },
    { risk_refs: [], new_risks: [] },
    { vote: 'invalid', risk_refs: [] },
    { vote: 'accept', risk_refs: [42] },
    { vote: 'accept', risk_refs: 'r-p-01-1' },
    { vote: 'accept', risk_refs: [], new_risks: {} },
    { vote: 'accept', risk_refs: [], new_risks: [{ text: 'risk', severity: 'bogus' }] },
    { vote: 'accept', risk_refs: [], new_risks: [null] },
    { vote: 'accept', risk_refs: [], new_risks: [{ text: 'x'.repeat(2001), severity: 'minor' }] },
    { vote: 'accept', risk_refs: [], new_risks: [], reason: '' },
    { vote: 'accept', risk_refs: [], new_risks: [], reason: 'x'.repeat(101) },
  ])('ignores malformed confirmations: %j', async (confirmation) => {
    const fixture = scenario({ confirmation });
    const result = await fixture.run();
    expect(fixture.prompts['phase-6-confirm']).toHaveLength(3);
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.block_reason).toBe('quorum_not_met');
    expect(result.parseErrors.some((e) => e.startsWith('phase6:'))).toBe(true);
    expect(result.audit.events.filter((e) => e.kind === 'confirmation_vote')).toHaveLength(0);
    expect(result.audit.events.filter((e) => e.kind === 'risk_registered')).toHaveLength(0);
  });

  it('does not register valid new risks from an invalid vote, even in audit', async () => {
    const result = await scenario({ confirmation: {
      vote: 'accept', risk_refs: ['r-nonexistent'], new_risks: [{ text: 'must not register', severity: 'major' }],
    } }).run();
    expect(result.status).toBe('blocked');
    expect(result.audit.events.filter((e) => e.kind === 'risk_registered')).toHaveLength(0);
  });

  it('registers each valid confirmation risk once, with no phantom audit events', async () => {
    const result = await scenario({ confirmation: {
      vote: 'accept', risk_refs: [riskId], new_risks: [{ text: 'new minor concern', severity: 'minor' }],
      reason: '确认该行动包可执行',
    } }).run();
    expect(result.status, JSON.stringify({ conclusion: result.conclusion, errors: result.parseErrors })).toBe('completed');
    const registrations = result.audit.events.filter((e) => e.kind === 'risk_registered');
    expect(registrations).toHaveLength(3);
    expect(new Set(registrations.map((e) => e.data.risk_id)).size).toBe(3);
  });
});

describe('batch 3: authorization material and written reason', () => {
  it('includes supplied package and risk descriptions', () => {
    const prompt = AUTHORIZE_PROMPT('topic', 'sha256:123', 'A=1', 'dissent',
      'a-01: Deploy cache (owner: executor)\ngoal: latency\nconstraints: no loss\nnumeric_conditions: TTL=60s',
      'r-1 [major]: Cache stampede');
    for (const value of ['a-01', 'Deploy cache', 'executor', 'latency', 'no loss', 'TTL=60s', 'r-1', 'major', 'Cache stampede']) {
      expect(prompt).toContain(value);
    }
  });

  it.each([undefined, '', '  ', 42, null])('does not authorize without a written reason: %j', async (reason) => {
    const fixture = scenario({ authorize: true, reason });
    const result = await fixture.run();
    expect(result.status).toBe('deadlock');
    expect(result.parseErrors).toContain('phase6:authorize: authorize requires a non-empty written reason');
    expect(fixture.prompts['phase-6-authorize']).toHaveLength(1);
    const prompt = fixture.prompts['phase-6-authorize'][0];
    for (const value of ['a-01', 'advocate draft 1', 'executor', '降低系统 P99 延迟', '不丢失数据', 'TTL=60s', riskId, 'major', '风险 A']) {
      expect(prompt).toContain(value);
    }
  });
});

describe('batch 3: repair material and refinement rounds', () => {
  it('sends risk description, proposal, current actions, and the advocate output format', async () => {
    const fixture = scenario({ blocker: true, rounds: 1 });
    await fixture.run();
    const prompt = fixture.prompts['phase-4-fix'][0];
    for (const value of [blockerDescription, '缓存优先方案的详细方案正文。', 'advocate draft 1', 'a-01', 'executor']) {
      expect(prompt).toContain(value);
    }
    const format = ADVOCATE_PROMPT('topic', '缓存优先方案', 'proposal', 'risks').split('要求：输出 JSON')[1];
    expect(prompt).toContain(`要求：输出 JSON${format}`);
    expect(FIX_PROMPT('topic', 'direction', 'risk description')).toContain('"risk_handling"');
  });

  it('runs all four refinement calls again and retains round-two repaired actions', async () => {
    const fixture = scenario({ blocker: true, rounds: 2 });
    const result = await fixture.run();
    expect(result.status, JSON.stringify({ conclusion: result.conclusion, errors: result.parseErrors })).toBe('completed');
    expect(fixture.prompts['phase-4-advocate']).toHaveLength(2);
    expect(fixture.prompts['phase-4-critic']).toHaveLength(4);
    expect(fixture.prompts['phase-4-fix']).toHaveLength(2);
    expect(fixture.prompts['phase-4-advocate'][1]).toContain('repaired actions round 1');
    expect(result.action_items.map((a) => a.text)).toEqual(['repaired actions round 2']);
    expect(result.risks.find((r) => r.source_risk_id === riskId)?.status).toBe('mitigated');
  });

  it.each([1, undefined])('runs only one pass with refine_rounds=%j', async (rounds) => {
    const fixture = scenario({ blocker: true, rounds });
    const result = await fixture.run();
    expect(result.status).toBe('blocked');
    expect(fixture.prompts['phase-4-advocate']).toHaveLength(1);
    expect(fixture.prompts['phase-4-fix']).toHaveLength(1);
    expect(fixture.prompts['phase-4-critic']).toHaveLength(2);
  });

  it('stops after convergence even when another round is available', async () => {
    const fixture = scenario({ blocker: true, rounds: 2, convergeEarly: true });
    const result = await fixture.run();
    expect(result.status, JSON.stringify({ conclusion: result.conclusion, errors: result.parseErrors })).toBe('completed');
    expect(fixture.prompts['phase-4-advocate']).toHaveLength(1);
    expect(fixture.prompts['phase-4-critic']).toHaveLength(1);
    expect(fixture.prompts['phase-4-fix']).toBeUndefined();
  });
});
