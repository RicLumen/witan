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
import { materialHash } from './host.js';

const HEX64 = 'a'.repeat(64);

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

const riskRec = (id: string, origin: string, text: string) => ({
  source_risk_id: id,
  risk_key: '0123456789abcdef',
  text,
  severity: 'major',
  status: 'open',
  origin,
});

const proposal = (id: string, author: string, direction: string) => ({
  proposal_id: id,
  author,
  data: proposalData(direction),
  // 与全局 risks 表同一值（fresh 局里是同一对象；fixture 用等值副本）。
  risks: [riskRec(`r-${id}-1`, id, id === 'p-01' ? '缓存穿透' : '队列堆积')],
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

const dissentD02 = () => ({
  direction_id: 'd-02',
  strongest_argument_ref: 'ev:p-02:1',
  rejected_because: 'top1 低于胜选方向。',
});

const dissentD01 = () => ({
  direction_id: 'd-01',
  strongest_argument_ref: 'ev:p-01:1',
  rejected_because: '与胜选方向重复。',
});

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
    risks: [riskRec('r-p-01-1', 'p-01', '缓存穿透'), riskRec('r-p-02-1', 'p-02', '队列堆积')],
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
  // d-02 的 top1（1）≥ 0.7 × 胜选方向 top1（1），属 required dissent，
  // 故合法 fixture 必须带 d-02 的异议；哈希必须重算，不能写假值。
  const snapshot = {
    version: 1,
    selected_direction_id: 'd-01',
    conclusion: '缓存优先',
    action_items: [action('a-01')],
    key_constraints: { goal: '降低系统 P99 延迟', constraints: ['不丢失数据'], numeric_conditions: ['TTL=60s'] },
    risks: [],
    dissent: [dissentD02()],
  };
  Object.assign(s, {
    selectedDirectionId: 'd-01',
    decisionRationale: '缓存方向 top1 且无阻断风险。',
    finalPkg: { conclusion: '缓存优先', actions: [action('a-01')], confidence: 'high' },
    dissentItems: [dissentD02()],
    mergedIds: [],
    snapshot,
    material_hash: materialHash(1, snapshot),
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

  it('action verification is optional and must be a non-empty string', () => {
    const stamp = (state: Record<string, unknown>, verification: string) => {
      const item = { ...action('a-01'), verification };
      (state.snapshot as { action_items: unknown[] }).action_items = [item];
      (state.finalPkg as { actions: unknown[] }).actions = [structuredClone(item)];
      state.material_hash = materialHash(1, state.snapshot);
    };
    const ok = stateFor('phase5');
    stamp(ok, '看命中率');
    expect(() => validateCheckpoint(envelope('phase5', ok))).not.toThrow();
    const bad = stateFor('phase5');
    stamp(bad, '  ');
    expect(() => validateCheckpoint(envelope('phase5', bad))).toThrow(/verification/);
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

  it('v2 断点带 pending 可接受（切片 3 消费）', () => {
    const e = envelope('phase1', stateFor('phase1'), {
      pending: {
        phase: 'phase2',
        responses: { 'phase2:alice': { ok: true, text: 'ballot' } },
        labelMaps: { alice: { A: 'p-01', B: 'p-02' } },
      },
    });
    const cp = validateCheckpoint(e);
    expect(cp.protocol).toBe('v2');
    expect(cp.pending?.phase).toBe('phase2');
    expect(cp.pending?.responses?.['phase2:alice']).toMatchObject({ ok: true, text: 'ballot' });
    expect(cp.pending?.labelMaps).toEqual({ alice: { A: 'p-01', B: 'p-02' } });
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

describe('v2 断点校验（第 2 轮：评审 findings 回归）', () => {
  it('P1-1：finalPkg 行动被改、快照与哈希原样，拒绝', () => {
    const s = stateFor('phase5');
    (s.finalPkg as { actions: { text: string }[] }).actions[0].text = '被篡改的行动';
    expect(() => validateCheckpoint(envelope('phase5', s))).toThrow(/snapshot.action_items must equal finalPkg.actions/);
  });

  it('P1-1：snapshot 行动被改，哈希对不上，拒绝', () => {
    const s = stateFor('phase5');
    (s.snapshot as { action_items: { text: string }[] }).action_items[0].text = '被篡改的行动';
    expect(() => validateCheckpoint(envelope('phase5', s))).toThrow(/material_hash must equal/);
  });

  it('P1-1：material_hash 被换成另一合法格式哈希，拒绝', () => {
    const s = stateFor('phase5');
    s.material_hash = `sha256:${'c'.repeat(64)}`;
    expect(() => validateCheckpoint(envelope('phase5', s))).toThrow(/material_hash must equal/);
  });

  it('P1-1：dissentItems 与 snapshot.dissent 不一致，拒绝', () => {
    const s = stateFor('phase5');
    s.dissentItems = [dissentD01()];
    expect(() => validateCheckpoint(envelope('phase5', s))).toThrow(/snapshot.dissent must equal dissentItems/);
  });

  it('P1-2：accepts 为空却称 unanimous，拒绝', () => {
    const s = stateFor('phase6');
    s.accepts = [];
    s.finalA = 0;
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/recomputed consensus level/);
  });

  it('P1-2：phase6 缺 final_validation，拒绝', () => {
    const s = stateFor('phase6');
    s.phases = (s.phases as { phase: string }[]).filter((p) => p.phase !== 'final_validation');
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/must end with final_validation/);
  });

  it('P1-2：accepts 重复，拒绝', () => {
    const s = stateFor('phase6');
    s.accepts = ['alice', 'alice'];
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/accepts must be unique/);
  });

  it('P1-2：authorized 为 refuse 却带 phase6 断点，拒绝', () => {
    const s = stateFor('phase6');
    s.authorized = 'refuse';
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/must be null or "authorize"/);
  });

  it('P1-2：无独立支持却称 supermajority，拒绝', () => {
    const s = stateFor('phase6');
    // d-01 的作者是 alice；仅 alice accept 即无独立支持。
    s.accepts = ['alice'];
    s.finalA = 1;
    s.level = 'supermajority';
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/recomputed consensus level/);
  });

  it('P2-3：phase1 断点夹带 directions，拒绝', () => {
    const s = stateFor('phase1');
    (s as Record<string, unknown>).directions = [];
    expect(() => validateCheckpoint(envelope('phase1', s))).toThrow(/must not appear before phase "phase3"/);
  });

  it('P2-3：phase1 断点夹带 confirmRound，拒绝', () => {
    const s = stateFor('phase1');
    (s as Record<string, unknown>).confirmRound = 1;
    expect(() => validateCheckpoint(envelope('phase1', s))).toThrow(/must not appear before phase "phase6"/);
  });

  it('P2-4：全局 risks 被清空、proposal 风险残留，拒绝', () => {
    const s = stateFor('phase1');
    s.risks = [];
    expect(() => validateCheckpoint(envelope('phase1', s))).toThrow(/has no matching global risk record/);
  });

  it('P2-4：全局 risks 出现重复 id，拒绝', () => {
    const s = stateFor('phase1');
    const risks = s.risks as unknown[];
    risks.push(risks[0]);
    expect(() => validateCheckpoint(envelope('phase1', s))).toThrow(/duplicate source_risk_id/);
  });

  it('P2-4：proposal 风险内容与全局记录不一致，拒绝', () => {
    const s = stateFor('phase1');
    const proposals = s.proposals as { risks: { text: string }[] }[];
    proposals[0].risks[0].text = '被篡改的风险文本';
    expect(() => validateCheckpoint(envelope('phase1', s))).toThrow(/differs from its global risk record/);
  });
});

describe('v2 断点校验（第 3 轮：评审 findings 回归）', () => {
  /** 篡改 snapshot 后必须同步重算哈希，否则死在哈希检查、触不到目标检查。 */
  const rehash = (s: ReturnType<typeof stateFor>) => {
    s.material_hash = materialHash(1, s.snapshot);
  };

  it('P2：candidateCatalog 的 d-01 authorSet 与 directions 不一致，拒绝', () => {
    const s = stateFor('phase6');
    const catalog = s.candidateCatalog as { direction_id: string; authorSet: string[] }[];
    catalog.find((d) => d.direction_id === 'd-01')!.authorSet = ['alice', 'bob'];
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/differs from its candidateCatalog record/);
  });

  it('P3：独立支持成对用例——票数相同、有独立支持时授权路径通过', () => {
    const s = stateFor('phase6');
    s.accepts = ['bob']; // 非作者，票数 1/2 与反例相同
    s.finalA = 1;
    s.authorized = 'authorize';
    s.level = 'plurality_decider';
    expect(() => validateCheckpoint(envelope('phase6', s))).not.toThrow();
  });

  it('P3：独立支持成对用例——票数相同、无独立支持时授权路径拒绝', () => {
    const s = stateFor('phase6');
    s.accepts = ['alice']; // 作者本人，票数 1/2 与正例相同
    s.finalA = 1;
    s.authorized = 'authorize';
    s.level = 'plurality_decider';
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/recomputed consensus level/);
  });

  it('P3：快照含未处理阻断项，拒绝（哈希已同步重算）', () => {
    const s = stateFor('phase6');
    (s.snapshot as { risks: unknown[] }).risks = [{
      source_risk_id: 'r-block-1',
      risk_key: '0123456789abcdef',
      text: '未处理的阻断风险',
      severity: 'blocker',
      status: 'open',
      origin: 'p-01',
    }];
    rehash(s);
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/must not contain open blockers/);
  });

  it('P3：快照 mitigated 风险处理证据过期，拒绝（哈希已同步重算）', () => {
    const s = stateFor('phase6');
    (s.snapshot as { risks: unknown[] }).risks = [{
      source_risk_id: 'r-mit-1',
      risk_key: '0123456789abcdef',
      text: '已处理但证据过期',
      severity: 'major',
      status: 'mitigated',
      origin: 'p-01',
      handling: '已处理',
      handling_draft_hash: 'a'.repeat(64),
      review_draft_hash: 'a'.repeat(64),
      linked_actions: [],
    }];
    rehash(s);
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/must carry current handling evidence/);
  });

  it('P3：行动 risk_ref 指向快照外风险，拒绝（两侧同步改、哈希已同步重算）', () => {
    const s = stateFor('phase6');
    const fpActions = (s.finalPkg as { actions: { risk_refs: string[] }[] }).actions;
    const snapActions = (s.snapshot as { action_items: { risk_refs: string[] }[] }).action_items;
    fpActions[0].risk_refs = ['r-ghost'];
    snapActions[0].risk_refs = ['r-ghost'];
    rehash(s);
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/must resolve to a snapshot risk/);
  });

  it('P3：required dissent 缺失，拒绝（两侧同步清空、哈希已同步重算）', () => {
    const s = stateFor('phase6');
    s.dissentItems = [];
    (s.snapshot as { dissent: unknown[] }).dissent = [];
    rehash(s);
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/missing required dissent/);
  });
});

describe('v2 断点校验（第 4 轮：评审 findings 回归）', () => {
  it('P2：candidateCatalog 出现重复 direction_id，拒绝（Map 取末条与 find 取首条的分歧）', () => {
    const s = stateFor('phase6');
    s.accepts = ['bob'];
    s.finalA = 1;
    s.authorized = 'authorize';
    s.level = 'plurality_decider';
    // 目录首条 d-01 authorSet ['alice']，追加同 id 记录 authorSet ['alice','bob']，
    // directions 同步为后一份：此前一致性检查比末条、重算取首条，会算出不同结论。
    const catalog = s.candidateCatalog as { direction_id: string; authorSet: string[] }[];
    catalog.push({ ...catalog[0], authorSet: ['alice', 'bob'] });
    const dirs = s.directions as { direction_id: string; authorSet: string[] }[];
    dirs.find((d) => d.direction_id === 'd-01')!.authorSet = ['alice', 'bob'];
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/duplicate direction_id/);
  });

  it('P2：directions 出现重复 direction_id，拒绝', () => {
    const s = stateFor('phase6');
    const dirs = s.directions as Record<string, unknown>[];
    dirs.push({ ...dirs[0] });
    expect(() => validateCheckpoint(envelope('phase6', s))).toThrow(/duplicate direction_id/);
  });
});

describe('v2 usage 回执字段校验（S1 round-1 P2-3）', () => {
  const usageEntry = (extra: Record<string, unknown>): Record<string, unknown> => ({
    cls: 'phase1', provider: 'alice', inputTokens: 10, outputTokens: 20, reserved: 30, settled: 30, ok: true,
    ...extra,
  });
  it('带完整回执字段的 usage 通过', () => {
    const s = stateFor('phase1');
    s.usage = [usageEntry({
      attemptId: 'independent:alice:phase1:alice#1', connectionRef: 'magpie/codex',
      requestedModel: 'codex/gpt-6.1-sol', reportedModel: 'gpt-6.1-sol',
      reportedInputTokens: 11, reportedOutputTokens: 21, reportedCachedTokens: 3, reportedReasoningTokens: 5,
      usageSource: 'reported', gatewayVisibility: 'gateway', responseId: 'resp-1',
    })];
    expect(() => validateCheckpoint(envelope('phase1', s))).not.toThrow();
  });
  it('旧记录（无回执字段）仍通过', () => {
    const s = stateFor('phase1');
    s.usage = [usageEntry({})];
    expect(() => validateCheckpoint(envelope('phase1', s))).not.toThrow();
  });
  it('负数上报、非法 usageSource、非法 gatewayVisibility 均拒绝', () => {
    for (const extra of [
      { reportedInputTokens: -5 },
      { reportedOutputTokens: Number.NaN },
      { usageSource: 'guess' },
      { gatewayVisibility: 'proxy' },
      { reportedModel: '' },
      { attemptId: '' },
      { upstreamReported: 'yes' },
    ]) {
      const s = stateFor('phase1');
      s.usage = [usageEntry(extra)];
      expect(() => validateCheckpoint(envelope('phase1', s))).toThrow();
    }
  });
});
