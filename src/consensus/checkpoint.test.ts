/**
 * 切片 2：v2 断点校验（validateCheckpoint / validateV2CheckpointState）。
 *
 * 正向：一个 phase1 断点完整通过；反向：每条硬性规则各有一个
 * 单点破坏用例（只改一处，其余保持合法），确保校验器 fail-closed。
 * 另 pin 住 checkpoint.ts 的本地调用类表与 metering 的导出表一致
 * （本地表是为避开 import 环而刻意复制的，漂移即 bug）。
 */
import { describe, it, expect } from 'vitest';
import { validateCheckpoint, V2_CALL_CLASSES } from '../deliberation/checkpoint.js';
import { CALL_CLASSES } from './metering.js';

const HEX64 = 'a'.repeat(64);
const HEX64B = 'b'.repeat(64);

const proposalData = (direction: string) => ({
  direction,
  proposal: `${direction}的详细方案正文。`,
  goal: '降低系统 P99 延迟',
  constraints: ['不丢失数据'],
  key_actions: ['部署', '验证'],
  numeric_conditions: ['TTL=60s'],
  applies_when: '读多写少',
  not_applies_when: '强一致场景',
  confidence: 'high',
  key_risks: [{ text: '缓存穿透', severity: 'major' }],
  summary: `${direction}摘要。`,
});

const proposal = (id: string, author: string, direction: string) => ({
  proposal_id: id,
  author,
  data: proposalData(direction),
  risks: [],
});

const frozenC2 = () => ({
  k_top: 2,
  K_select: 1,
  quorum_min: 2,
  dedup_tau_auto: 0.9,
  dedup_tau_low: 0.5,
  dedup_model: 'fake',
  dedup_strict: false,
  refine_rounds: 2,
  require_peer_review: true,
  gray_zone_batch: false,
  confirm_revote_max: 2,
  confirm_window_ms: 5000,
  max_pairs: 10,
  risk_accept_authority: 'decider',
  weights: 'equal',
  budget_cap_tokens: 205000,
});

const roster = () => ({
  deliberators: ['alice', 'bob'],
  decider: 'alice',
  degraded: [],
  participants: [
    { id: 'alice', transport: 'mock', had_credential: false },
    { id: 'bob', transport: 'mock', had_credential: false },
  ],
});

const direction = (id: string, member: string, author: string) => ({
  direction_id: id,
  members: [member],
  representative: member,
  merged_from: [],
  co_authors: [author],
  authorSet: [author],
  top1: 1,
  score: 9,
});

const action = (id: string) => ({ id, text: `行动 ${id}`, owner: 'executor', risk_refs: [] });

/** 累积产物：phase 参数决定装到哪一层（phase1..phase6 全量合法）。 */
const stateFor = (phase: string): Record<string, unknown> => {
  const phases = ['phase1', 'phase2', 'phase3', 'phase4', 'phase5', 'phase6']
    .slice(0, ['phase1', 'phase2', 'phase3', 'phase4', 'phase5', 'phase6'].indexOf(phase) + 1)
    .map((p) => ({ phase: p, status: 'ok' as const }));
  if (phase === 'phase6') phases.push({ phase: 'final_validation', status: 'ok' as const });
  const s: Record<string, unknown> = {
    startedAt: '2026-10-24T12:00:00.000Z',
    runId: 'run-1',
    admission: { upper: 1000, nominal: 500 },
    phases,
    parseErrors: [],
    degraded: [],
    frozenE: ['alice', 'bob'],
    consensus_v2: frozenC2(),
    calls: { phase1: 2 },
    tokens: { consumed: 100, bound: 200 },
    usage: [],
    risks: [],
    pendingRisks: [],
    finalGaps: [],
    finalGapsBlock: false,
    proposals: [proposal('p-01', 'alice', '缓存优先方案'), proposal('p-02', 'bob', '队列削峰方案')],
  };
  if (phase === 'phase1') return s;
  Object.assign(s, {
    validBallots: [
      { voter: 'alice', rankedIds: ['p-02'], scoresById: { 'p-02': 9 }, reasonsById: {} },
      { voter: 'bob', rankedIds: ['p-01'], scoresById: { 'p-01': 9 }, reasonsById: {} },
    ],
    ranked: [
      { proposalId: 'p-01', top1: 1, score: 9, rank: 1 },
      { proposalId: 'p-02', top1: 1, score: 9, rank: 2 },
    ],
    selected: [{ proposalId: 'p-01', top1: 1, score: 9, rank: 1 }],
    K_eff: 1,
  });
  if (phase === 'phase2') return s;
  Object.assign(s, {
    directions: [direction('d-01', 'p-01', 'alice')],
    candidateCatalog: [direction('d-01', 'p-01', 'alice'), direction('d-02', 'p-02', 'bob')],
    dirIndex: [['p-01', 'd-01'], ['p-02', 'd-02']],
    grayPairsUsed: 0,
  });
  if (phase === 'phase3') return s;
  Object.assign(s, {
    refined: [['d-01', { actions: [action('a-01')], conclusion: '缓存优先', peerReview: 'ok' }]],
    directionBlocked: [],
    viable: ['d-01'],
  });
  if (phase === 'phase4') return s;
  Object.assign(s, {
    selectedDirectionId: 'd-01',
    decisionRationale: '缓存方向 top1 且无阻断风险。',
    finalPkg: { conclusion: '缓存优先', actions: [action('a-01')], confidence: 'high' },
    dissentItems: [],
    mergedIds: [],
    snapshot: {
      version: 1,
      selected_direction_id: 'd-01',
      conclusion: '缓存优先',
      action_items: [action('a-01')],
      key_constraints: { goal: '降低系统 P99 延迟', constraints: ['不丢失数据'], numeric_conditions: ['TTL=60s'] },
      risks: [],
      dissent: [],
    },
    material_hash: `sha256:${HEX64B}`,
    materialVersion: 1,
  });
  if (phase === 'phase5') return s;
  Object.assign(s, {
    confirmRound: 1,
    revotesUsed: 0,
    finalA: 2,
    respondents: 2,
    accepts: ['alice', 'bob'],
    level: 'unanimous',
    authorized: null,
  });
  return s;
};

const envelope = (phase: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  schema_version: 1,
  job_id: 'job-1',
  protocol: 'v2',
  phase,
  state,
  audit_digest: { count: 5, tail: HEX64 },
  calls_made: 3,
  topic: '如何降低系统 P99 延迟？',
  roles: { deliberators: ['alice', 'bob'], decider: 'alice' },
  frozen_roster: roster(),
  updated_at: '2026-10-24T12:00:00.000Z',
  ...extra,
});

describe('v2 断点校验', () => {
  it('合法 phase1 断点通过', () => {
    const cp = validateCheckpoint(envelope('phase1', stateFor('phase1')));
    expect(cp.protocol).toBe('v2');
    expect(cp.phase).toBe('phase1');
  });

  it('合法 phase6 断点通过（含 final_validation 尾项）', () => {
    const cp = validateCheckpoint(envelope('phase6', stateFor('phase6')));
    expect(cp.phase).toBe('phase6');
  });

  it('phase2 断点缺 validBallots 拒绝', () => {
    const s = stateFor('phase2');
    delete s.validBallots;
    expect(() => validateCheckpoint(envelope('phase2', s))).toThrow(/validBallots/);
  });

  it('非法阶段名拒绝', () => {
    expect(() => validateCheckpoint(envelope('phase7', stateFor('phase1')))).toThrow(/phase7/);
  });

  it('phases[] 顺序错乱拒绝', () => {
    const s = stateFor('phase2');
    s.phases = [{ phase: 'phase2', status: 'ok' }, { phase: 'phase1', status: 'ok' }];
    expect(() => validateCheckpoint(envelope('phase2', s))).toThrow(/phases must be exactly/);
  });

  it('缺 audit_digest 拒绝（v2 必填）', () => {
    const e = envelope('phase1', stateFor('phase1')) as Record<string, unknown>;
    delete e.audit_digest;
    expect(() => validateCheckpoint(e)).toThrow(/audit_digest is required/);
  });

  it('audit_digest tail 非 64-hex 拒绝', () => {
    const e = envelope('phase1', stateFor('phase1'));
    e.audit_digest = { count: 5, tail: 'zz' };
    expect(() => validateCheckpoint(e)).toThrow(/64-hex/);
  });

  it('audit_digest count 为负拒绝', () => {
    const e = envelope('phase1', stateFor('phase1'));
    e.audit_digest = { count: -1, tail: HEX64 };
    expect(() => validateCheckpoint(e)).toThrow(/non-negative integer/);
  });

  it('v2 断点带 pending 拒绝（切片 3 才消费）', () => {
    const e = envelope('phase1', stateFor('phase1'), {
      pending: { phase: 'phase2' },
    });
    expect(() => validateCheckpoint(e)).toThrow(/pending is not consumable/);
  });

  it('frozen roster 含 api_key 拒绝', () => {
    const e = envelope('phase1', stateFor('phase1'));
    (e.frozen_roster as { participants: Record<string, unknown>[] }).participants[0].api_key = 'secret';
    expect(() => validateCheckpoint(e)).toThrow(/never carry api_key/);
  });

  it('frozen base_url 含内嵌凭据拒绝', () => {
    const e = envelope('phase1', stateFor('phase1'));
    (e.frozen_roster as { participants: Record<string, unknown>[] }).participants[0].base_url =
      'https://user:pass@example.com/v1';
    expect(() => validateCheckpoint(e)).toThrow(/embedded credentials/);
  });

  it('未知调用类拒绝', () => {
    const s = stateFor('phase1');
    s.calls = { phase1: 2, nope: 1 };
    expect(() => validateCheckpoint(envelope('phase1', s))).toThrow(/unknown call class/);
  });

  it('tokens 超预算上限拒绝', () => {
    const s = stateFor('phase1');
    s.tokens = { consumed: 205001, bound: 205001 };
    expect(() => validateCheckpoint(envelope('phase1', s))).toThrow(/must not exceed/);
  });

  it('phase4 refined 与 viable 不一致拒绝', () => {
    const s = stateFor('phase4');
    s.viable = ['d-01', 'd-02'];
    expect(() => validateCheckpoint(envelope('phase4', s))).toThrow(/viable must equal the refined/);
  });

  it('phase5 snapshot 与 selectedDirectionId 不一致拒绝', () => {
    const s = stateFor('phase5');
    (s.snapshot as Record<string, unknown>).selected_direction_id = 'd-02';
    expect(() => validateCheckpoint(envelope('phase5', s))).toThrow(/selected_direction_id must equal/);
  });

  it('phase6 finalA 与 accepts 长度不一致拒绝', () => {
    const s = stateFor('phase6');
    s.finalA = 1;
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/finalA must equal accepts.length/);
  });

  it('phase6 level 为 null 拒绝（null level 永不到 final_validation）', () => {
    const s = stateFor('phase6');
    s.level = null;
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/level must be/);
  });

  it('phase6 revotesUsed 超 confirm_revote_max 拒绝', () => {
    const s = stateFor('phase6');
    s.revotesUsed = 3;
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/must not exceed.*confirm_revote_max/);
  });

  it('frozenE 与提案作者顺序不一致拒绝', () => {
    const s = stateFor('phase1');
    s.frozenE = ['bob', 'alice'];
    expect(() => validateCheckpoint(envelope('phase1', s))).toThrow(/frozenE must equal the proposal authors/);
  });

  it('调用类表与 metering 导出一致（防本地复制漂移）', () => {
    expect([...V2_CALL_CLASSES].sort()).toEqual([...CALL_CLASSES].sort());
  });
});
