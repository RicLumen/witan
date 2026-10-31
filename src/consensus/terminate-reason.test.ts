/**
 * Parse and schema failures in Phase 5 and Phase 6 revision are
 * validation_failed. A missing provider reply stays provider_failure.
 */
import { describe, expect, it } from 'vitest';
import { deliberateV2 } from './protocol.js';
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

const PROPOSALS: Record<string, string> = {
  alice: proposal('SUMMARY-A', '缓存优先方案'),
  bob: proposal('SUMMARY-B', '队列削峰方案'),
  carol: proposal('SUMMARY-C', '限流降级方案'),
};

function labelOf(text: string, tag: string): string {
  const parts = text.split(/--- (\S+) ---/);
  for (let i = 1; i + 1 < parts.length; i += 2) {
    if (parts[i + 1].includes(tag)) return parts[i];
  }
  throw new Error(`label not found for ${tag}`);
}

type Phase5 = 'select' | 'unparseable' | 'down';
type Revision = 'none' | 'unparseable' | 'down';

function script(id: string, first: string, second: string, phase5: Phase5, revision: Revision) {
  return (_i: number, messages: ChatMessage[]) => {
    const text = messages.map((m) => m.content).join('\n');
    if (text.includes('[witan-v2:phase-1-proposal]')) return PROPOSALS[id];
    if (text.includes('[witan-v2:phase-2-ballot]')) {
      const a = labelOf(text, first);
      const b = labelOf(text, second);
      return json({
        ranked: [a, b],
        scores: { [a]: 9, [b]: 4 },
        reasons: { [a]: `${id} 选择 ${first}`, [b]: `${id} 的次选` },
        reason: '按目标匹配度排序',
      });
    }
    if (text.includes('[witan-v2:phase-4-advocate]')) {
      return json({
        direction: '方向',
        action_items: [{ id: 'a-01', text: '部署所选方案', owner: 'executor', risk_refs: [] }],
        risk_handling: [],
        new_risks: [],
      });
    }
    if (text.includes('[witan-v2:phase-4-critic]')) {
      return json({ verdict: 'pass', blocking_unresolved: [], new_risks: [] });
    }
    if (text.includes('[witan-v2:phase-4-fix]')) {
      if (!text.includes('确认轮中新发现的阻断风险')) {
        return json({
          direction: '方向',
          action_items: [{ id: 'a-01', text: '部署所选方案', owner: 'executor', risk_refs: [] }],
          risk_handling: [],
          new_risks: [],
        });
      }
      if (revision === 'down') throw new Error('revision provider down');
      return 'this is not json';
    }
    if (text.includes('[witan-v2:phase-5-select]')) {
      if (phase5 === 'down') throw new Error('decider down');
      if (phase5 === 'unparseable') return 'this is not json';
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
      const new_risks = revision !== 'none' && id === 'bob'
        ? [{ text: '确认中发现数据库没有 failover', severity: 'blocker' }]
        : [];
      return json({ vote: 'accept', risk_refs: [], new_risks, reason: '确认该行动包可执行' });
    }
    if (text.includes('[witan-v2:risk-disposition]')) return json({ risk_decisions: [] });
    throw new Error(`no scripted reply for ${id}: ${text.slice(0, 120)}`);
  };
}

function config(v2: Record<string, unknown> = {}): WitanConfig {
  const ids = ['alice', 'bob', 'carol'];
  return {
    version: 1,
    participants: Object.fromEntries(ids.map((id) => [id, { transport: 'mock' }])),
    roles: { deliberators: ids, decider: 'carol', summarizer: 'alice', verifier: 'alice' },
    consensus_v2: { confirm_window_ms: 5000, budget_cap_tokens: 1_000_000, ...v2 },
  };
}

function run(prefs: Record<string, [string, string]>, phase5: Phase5, revision: Revision, v2: Record<string, unknown> = {}) {
  const ids = ['alice', 'bob', 'carol'];
  const mocks: Record<string, MockProvider> = {};
  for (const id of ids) {
    const [first, second] = prefs[id];
    mocks[id] = new MockProvider(id, { replies: script(id, first, second, phase5, revision) });
  }
  return deliberateV2('降低延迟', config(v2), { createProvider: (id) => mocks[id] });
}

const cycle: Record<string, [string, string]> = {
  alice: ['SUMMARY-B', 'SUMMARY-C'],
  bob: ['SUMMARY-C', 'SUMMARY-A'],
  carol: ['SUMMARY-A', 'SUMMARY-B'],
};
// Top-1 concentrates on A without anyone ranking their own proposal.
const single: Record<string, [string, string]> = {
  alice: ['SUMMARY-B', 'SUMMARY-C'],
  bob: ['SUMMARY-A', 'SUMMARY-C'],
  carol: ['SUMMARY-A', 'SUMMARY-B'],
};

describe('v2 terminate reasons', () => {
  it('records an unparseable Phase 5 decider reply as validation_failed', async () => {
    const result = await run(cycle, 'unparseable', 'none');
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.block_reason).toBe('validation_failed');
    expect(result.stop_reason).toBe('validation_failed');
    expect(result.conclusion).toContain('unparseable');
    expect(result.phases.find((p) => p.phase === 'phase5')?.detail).toBe('decider output unparseable');
  }, 30000);

  it('keeps a failed Phase 5 decider call as provider_failure', async () => {
    const result = await run(cycle, 'down', 'none');
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.block_reason).toBe('provider_failure');
    expect(result.stop_reason).toBe('quorum_failed');
    expect(result.conclusion).toContain('Decider call failed');
  }, 30000);

  it('records an unparseable bounded revision as validation_failed', async () => {
    const result = await run(single, 'select', 'unparseable', { K_select: 1 });
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.block_reason).toBe('validation_failed');
    expect(result.stop_reason).toBe('validation_failed');
    expect(result.conclusion).toBe('Bounded revision failed.');
    expect(result.phases.find((p) => p.phase === 'phase6')?.detail).toBe('revision failed');
  }, 30000);

  it('keeps a failed bounded-revision call as provider_failure', async () => {
    const result = await run(single, 'select', 'down', { K_select: 1 });
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.block_reason).toBe('provider_failure');
    expect(result.stop_reason).toBe('quorum_failed');
    expect(result.conclusion).toBe('Bounded revision failed.');
  }, 30000);
});
