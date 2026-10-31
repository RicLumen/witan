/**
 * Audit P2: default K_select, decider dedup without embeddings,
 * optional action verification.
 */
import { describe, expect, it } from 'vitest';
import { deliberateV2 } from './protocol.js';
import { ADVOCATE_PROMPT } from './prompts.js';
import { defaultKSelect } from './types.js';
import { MockProvider } from '../providers/mock.js';
import type { ChatMessage } from '../providers/types.js';
import type { WitanConfig } from '../config/types.js';

const json = (v: unknown) => '```json\n' + JSON.stringify(v) + '\n```';

function proposal(tag: string, direction: string) {
  return json({
    direction,
    proposal: `${direction}的详细方案正文，标记 ${tag}。`,
    goal: '降低系统 P99 延迟',
    constraints: ['不丢失数据'],
    key_actions: ['部署', '验证'],
    numeric_conditions: ['TTL=60s'],
    applies_when: '读多写少',
    not_applies_when: '强一致场景',
    confidence: 'high',
    key_risks: [{ text: `${tag} 风险`, severity: 'major' }],
    summary: `${tag} ${direction}摘要。`,
  });
}

function labelOf(text: string, tag: string): string {
  const parts = text.split(/--- (\S+) ---/);
  for (let i = 1; i + 1 < parts.length; i += 2) {
    if (parts[i + 1].includes(tag)) return parts[i];
  }
  throw new Error(`label not found for ${tag}`);
}

const PROPOSALS: Record<string, string> = {
  alice: proposal('SUMMARY-A', '缓存优先方案'),
  bob: proposal('SUMMARY-B', '队列削峰方案'),
  carol: proposal('SUMMARY-C', '限流降级方案'),
  dave: proposal('SUMMARY-D', '预热方案'),
};

interface Pref { first: string; firstScore: number; second: string; secondScore: number }

function script(id: string, pref: Pref, gray: 'same' | 'different' | 'absent', verification?: unknown) {
  return (_i: number, messages: ChatMessage[]) => {
    const text = messages.map((m) => m.content).join('\n');
    if (text.includes('[witan-v2:phase-1-proposal]')) return PROPOSALS[id];
    if (text.includes('[witan-v2:phase-2-ballot]')) {
      const first = labelOf(text, pref.first);
      const second = labelOf(text, pref.second);
      return json({
        ranked: [first, second],
        scores: { [first]: pref.firstScore, [second]: pref.secondScore },
        reasons: { [first]: `${id} 选择 ${pref.first}`, [second]: `${id} 的次选` },
        reason: '按目标匹配度排序',
      });
    }
    if (text.includes('[witan-v2:phase-3-gray]')) {
      if (gray === 'absent') throw new Error('gray call was not expected');
      const ids = [...text.matchAll(/PAIR (pair-\d+)/g)].map((m) => m[1]);
      return json({
        verdicts: Object.fromEntries(ids.map((pair) => [pair, gray])),
        diff_fields: Object.fromEntries(ids.map((pair) => [pair, gray === 'same' ? [] : ['goal']])),
      });
    }
    if (text.includes('[witan-v2:phase-4-advocate]') || text.includes('[witan-v2:phase-4-fix]')) {
      const item: Record<string, unknown> = { id: 'a-01', text: '部署所选方案', owner: 'executor', risk_refs: [] };
      if (verification !== undefined) item.verification = verification;
      return json({ direction: '方向', action_items: [item], risk_handling: [], new_risks: [] });
    }
    if (text.includes('[witan-v2:phase-4-critic]')) {
      return json({ verdict: 'pass', blocking_unresolved: [], new_risks: [] });
    }
    if (text.includes('[witan-v2:phase-5-select]')) {
      const viable = [...text.matchAll(/--- 方向 (d-\d+)：/g)].map((m) => m[1]);
      const selectId = viable[0] ?? 'd-01';
      const dissent = viable.filter((did) => did !== selectId).map((did) => {
        const ref = text.match(new RegExp(`ev:${did}:[\\w:.-]+`));
        return {
          direction_id: did,
          strongest_argument_ref: ref ? ref[0] : `ev:${did}:field:goal`,
          rejected_because: `${did} 的最强论点不足以改变选择。`,
        };
      });
      return json({
        selected_direction_id: selectId,
        decision_rationale: '入围方向里这一份次分更高，行动可核验；其余方向的最强论点已经逐项比较，不足以改变选择。',
        dissent,
      });
    }
    if (text.includes('[witan-v2:phase-6-confirm]')) {
      return json({ vote: 'accept', risk_refs: [], new_risks: [], reason: '确认该行动包可执行' });
    }
    if (text.includes('[witan-v2:risk-disposition]')) return json({ risk_decisions: [] });
    throw new Error(`no scripted reply for ${id}: ${text.slice(0, 80)}`);
  };
}

function config(ids: string[], v2: Record<string, unknown> = {}): WitanConfig {
  return {
    version: 1,
    participants: Object.fromEntries(ids.map((id) => [id, { transport: 'mock' }])),
    roles: { deliberators: ids, decider: ids[ids.length - 1], summarizer: ids[0], verifier: ids[0] },
    consensus_v2: { confirm_window_ms: 5000, budget_cap_tokens: 1_000_000, ...v2 },
  };
}

const cycle: Record<string, Pref> = {
  alice: { first: 'SUMMARY-B', firstScore: 9, second: 'SUMMARY-C', secondScore: 4 },
  bob: { first: 'SUMMARY-C', firstScore: 8, second: 'SUMMARY-A', secondScore: 3 },
  carol: { first: 'SUMMARY-A', firstScore: 7, second: 'SUMMARY-B', secondScore: 6 },
};

function run(ids: string[], prefs: Record<string, Pref>, v2: Record<string, unknown> = {}, gray: 'same' | 'different' | 'absent' = 'different', verification?: unknown) {
  const mocks: Record<string, MockProvider> = {};
  for (const id of ids) mocks[id] = new MockProvider(id, { replies: script(id, prefs[id], gray, verification) });
  return deliberateV2('降低延迟', config(ids, v2), { createProvider: (id) => mocks[id] }).then((result) => ({
    result,
    texts: Object.values(mocks).flatMap((m) => m.calls.map((c) => c.messages.map((x) => x.content).join('\n'))),
  }));
}

describe('default K_select', () => {
  it('is min(3, n-1)', () => {
    expect(defaultKSelect(2)).toBe(1);
    expect(defaultKSelect(3)).toBe(2);
    expect(defaultKSelect(4)).toBe(3);
    expect(defaultKSelect(10)).toBe(3);
  });

  it('does not send every direction to refine on a 3-person first-choice cycle', async () => {
    const { result, texts } = await run(['alice', 'bob', 'carol'], cycle);
    const selected = result.audit.events.find((e) => e.kind === 'phase2_selected');
    expect(selected?.data.K_eff).toBe(2);
    expect(selected?.data.selected).toHaveLength(2);
    expect(texts.filter((t) => t.includes('[witan-v2:phase-4-advocate]'))).toHaveLength(2);
    expect(texts.filter((t) => t.includes('[witan-v2:phase-3-gray]'))).toHaveLength(1);
  }, 30000);

  it('keeps an explicit K_select of 3', async () => {
    const { result, texts } = await run(['alice', 'bob', 'carol'], cycle, { K_select: 3 });
    expect(result.audit.events.find((e) => e.kind === 'phase2_selected')?.data.K_eff).toBe(3);
    expect(texts.filter((t) => t.includes('[witan-v2:phase-4-advocate]'))).toHaveLength(3);
  }, 30000);
});

describe('dedup without embeddings', () => {
  it('merges a pool of three when the decider says they are the same', async () => {
    const { result, texts } = await run(['alice', 'bob', 'carol'], cycle, {}, 'same');
    expect(texts.filter((t) => t.includes('[witan-v2:phase-3-gray]'))).toHaveLength(1);
    expect(result.audit.events.some((e) => e.kind === 'dedup_decider_batch' && e.data.candidates === 3)).toBe(true);
    expect(result.phases.find((p) => p.phase === 'phase3')?.detail).toMatch(/1 directions/);
  }, 30000);

  it('does not call the decider for a pool larger than three', async () => {
    const prefs: Record<string, Pref> = {
      // Every proposal receives a score, so the dedup pool is 4, not the
      // three that happen to get a top-1 vote.
      alice: { first: 'SUMMARY-B', firstScore: 9, second: 'SUMMARY-D', secondScore: 4 },
      bob: { first: 'SUMMARY-A', firstScore: 9, second: 'SUMMARY-C', secondScore: 4 },
      carol: { first: 'SUMMARY-A', firstScore: 8, second: 'SUMMARY-D', secondScore: 3 },
      dave: { first: 'SUMMARY-B', firstScore: 7, second: 'SUMMARY-C', secondScore: 5 },
    };
    const { result, texts } = await run(['alice', 'bob', 'carol', 'dave'], prefs, { K_select: 2 }, 'absent');
    expect(texts.some((t) => t.includes('[witan-v2:phase-3-gray]'))).toBe(false);
    const recorded = result.audit.events.find((e) => e.kind === 'dedup_no_embedding');
    expect(recorded?.data.decider_batch).toBe(false);
    expect(result.audit.events.some((e) => e.kind === 'dedup_decider_batch')).toBe(false);
    expect(texts.filter((t) => t.includes('[witan-v2:phase-4-advocate]'))).toHaveLength(2);
  }, 30000);

  it('still blocks in strict mode instead of asking the decider', async () => {
    const { result, texts } = await run(['alice', 'bob', 'carol'], cycle, { dedup_strict: true }, 'absent');
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.block_reason).toBe('provider_failure');
    expect(texts.some((t) => t.includes('[witan-v2:phase-3-gray]'))).toBe(false);
    expect(texts.some((t) => t.includes('[witan-v2:phase-4-advocate]'))).toBe(false);
  }, 30000);
});

describe('optional action verification', () => {
  it('is named in the advocate prompt', () => {
    expect(ADVOCATE_PROMPT('topic', '方向', '正文', '风险')).toContain('"verification"');
  });

  it('keeps a verification string on the finished action', async () => {
    const prefs: Record<string, Pref> = {
      alice: { first: 'SUMMARY-B', firstScore: 9, second: 'SUMMARY-C', secondScore: 4 },
      bob: { first: 'SUMMARY-A', firstScore: 8, second: 'SUMMARY-C', secondScore: 3 },
      carol: { first: 'SUMMARY-A', firstScore: 7, second: 'SUMMARY-B', secondScore: 6 },
    };
    const { result, texts } = await run(['alice', 'bob', 'carol'], prefs, { K_select: 1 }, 'absent', '看命中率');
    expect(result.status, result.conclusion).toBe('completed');
    expect(result.action_items.map((a) => a.verification)).toEqual(['看命中率']);
    expect(texts.some((t) => t.includes('verify: 看命中率'))).toBe(true);
    expect(texts.some((t) => t.includes('[witan-v2:phase-3-gray]'))).toBe(false);
  }, 30000);

  it('rejects a non-string verification', async () => {
    const prefs: Record<string, Pref> = {
      alice: { first: 'SUMMARY-B', firstScore: 9, second: 'SUMMARY-C', secondScore: 4 },
      bob: { first: 'SUMMARY-A', firstScore: 8, second: 'SUMMARY-C', secondScore: 3 },
      carol: { first: 'SUMMARY-A', firstScore: 7, second: 'SUMMARY-B', secondScore: 6 },
    };
    const { result } = await run(['alice', 'bob', 'carol'], prefs, { K_select: 1 }, 'absent', 12);
    expect(result.status).toBe('blocked');
    expect(result.parseErrors.some((e) => e.includes('verification'))).toBe(true);
  }, 30000);
});
