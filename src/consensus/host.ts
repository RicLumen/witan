/**
 * 共识协议 v2 的 host 侧纯函数（无 IO、可单元测试）。
 *
 * 逐字对应 docs/protocols/consensus-v2.md：
 * - §4.2 quorum 与分母口径（冻结 E）
 * - §5 Phase 2 票面校验、聚合（top1 主分/score 次分/多数保护>50%/K_eff）。边界平票由协议引擎就地判断。
 * - §5 Phase 3 合并映射（每人每方向只计一次权重）、代表选择规则
 * - §6 required_dissent_ids
 * - Phase 6 共识等级计算（含独立支持条件、A=0 永不授予）
 * - material_hash（sha256 规范化）
 *
 * 所有聚合由 host 计算，不由模型自报（§2 P4）。
 */
import { createHash } from 'node:crypto';
import type {
  ConfirmationVote,
  ConsensusLevel,
  ProposalV1,
  ValidBallot,
} from './types.js';
import type { InformationGap } from '../deliberation/output.js';

/** Markdown lines for a v2 confirmation ballot list. */
export function confirmationVoteLines(votes: ConfirmationVote[]): string[] {
  return votes.map((v) => {
    const note = v.submitted_vote === v.vote ? '' : ` (submitted ${v.submitted_vote}; gaps block the conclusion)`;
    return `- ${v.voter}: ${v.vote}${note} — ${v.reason}`;
  });
}

/** 确定性 JSON 序列化（键排序），用于哈希。 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * material_hash：规范化哈希，覆盖版本号 + 载荷。
 * 随机展示标签、审计事件不进入哈希（§5 Phase 5）。
 */
export function materialHash(version: number, payload: unknown): string {
  return `sha256:${sha256Hex(canonicalize({ version, payload }))}`;
}

/** 文本规范化：去首尾空白、压缩空白、转小写。 */
export function normalizeText(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** risk_key：风险语义等价键 = 规范化文本哈希（§5 Phase 1）。 */
export function riskKey(text: string): string {
  return sha256Hex(normalizeText(text)).slice(0, 16);
}

// ---------------------------------------------------------------------------
// 票面校验（§5 Phase 2）
// ---------------------------------------------------------------------------

export interface BallotContext {
  voterId: string;
  /** 投票者自己的 proposal_id（禁自投用）。 */
  ownProposalId: string;
  /** 匿名标签 -> proposal_id（本轮本投票者的映射）。 */
  labelToProposal: Map<string, string>;
  kTop: number;
}

export interface BallotCheck {
  ok: boolean;
  errors: string[];
  ballot?: ValidBallot;
}

/**
 * 严格票面校验。任一失败 → 整张票作废（invalid_ballot），不计入有效响应。
 * 含禁自投（§4.3）：排名/打分出现自身 ID 即作废。
 */
export function validateBallot(raw: unknown, ctx: BallotContext): BallotCheck {
  const errors: string[] = [];
  const fail = (ok: false): BallotCheck => ({ ok, errors });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('ballot must be an object');
    return fail(false);
  }
  const b: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  const validLabels = new Set(ctx.labelToProposal.keys());
  const ownLabel = [...ctx.labelToProposal.entries()].find(([, pid]) => pid === ctx.ownProposalId)?.[0];
  // The prompt demands the bare label. Models still answer "方案 C";
  // that one prefix is accepted. Anything else stays an unknown label.
  const bare = (label: string): string => {
    if (validLabels.has(label)) return label;
    const stripped = label.replace(/^方案\s*/, '');
    return stripped !== label && validLabels.has(stripped) ? stripped : label;
  };
  if (Array.isArray(b.ranked)) {
    b.ranked = b.ranked.map((entry) => (typeof entry === 'string' ? bare(entry) : entry));
  }
  for (const field of ['scores', 'reasons'] as const) {
    const value = b[field];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const remapped: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const label = bare(key);
      if (Object.prototype.hasOwnProperty.call(remapped, label)) {
        errors.push(`${field} has duplicate label "${label}"`);
        return fail(false);
      }
      remapped[label] = entry;
    }
    b[field] = remapped;
  }

  // ranked
  if (!Array.isArray(b.ranked)) {
    errors.push('ranked must be an array');
    return fail(false);
  }
  const ranked = b.ranked as unknown[];
  if (ranked.some((x) => typeof x !== 'string')) {
    errors.push('ranked must be string[]');
    return fail(false);
  }
  const rankedStr = ranked as string[];
  if (new Set(rankedStr).size !== rankedStr.length) {
    errors.push('ranked has duplicates');
    return fail(false);
  }
  if (rankedStr.length > ctx.kTop) {
    errors.push(`ranked length ${rankedStr.length} exceeds k_top ${ctx.kTop}`);
    return fail(false);
  }
  for (const label of rankedStr) {
    if (!validLabels.has(label)) {
      errors.push(`ranked has unknown label "${label}"`);
      return fail(false);
    }
  }

  // 弃权：空 ranked + 空 scores。R-03：弃权分支同样先做完整票面校验
  //（reasons 非法同样整票作废），只是不计入 Phase 2 quorum。
  const scoresRaw = b.scores;
  const scoresIsEmpty =
    scoresRaw === undefined ||
    (typeof scoresRaw === 'object' && scoresRaw !== null && Object.keys(scoresRaw).length === 0);
  if (rankedStr.length === 0) {
    if (!scoresIsEmpty) {
      errors.push('abstain ballot must have empty scores');
      return fail(false);
    }
    if (b.reasons !== undefined) {
      if (!b.reasons || typeof b.reasons !== 'object' || Array.isArray(b.reasons)) {
        errors.push('reasons must be an object');
        return fail(false);
      }
      if (Object.keys(b.reasons as Record<string, unknown>).length > 0) {
        errors.push('abstain ballot must not carry reasons');
        return fail(false);
      }
    }
    return {
      ok: true,
      errors,
      ballot: { voter: ctx.voterId, rankedIds: [], scoresById: {}, reasonsById: {} },
    };
  }

  // scores
  if (!scoresRaw || typeof scoresRaw !== 'object' || Array.isArray(scoresRaw)) {
    errors.push('scores must be an object');
    return fail(false);
  }
  const scores = scoresRaw as Record<string, unknown>;
  const scoreLabels = Object.keys(scores);
  // ranked 与 scores 的候选集合必须一致
  const rankedSet = new Set(rankedStr);
  const scoreSet = new Set(scoreLabels);
  if (rankedSet.size !== scoreSet.size || ![...rankedSet].every((l) => scoreSet.has(l))) {
    errors.push('ranked and scores must cover the same candidate set');
    return fail(false);
  }
  const scoresByLabel: Record<string, number> = {};
  for (const label of scoreLabels) {
    if (!validLabels.has(label)) {
      errors.push(`scores has unknown label "${label}"`);
      return fail(false);
    }
    const v = scores[label];
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 10) {
      errors.push(`scores["${label}"] must be an integer 1..10`);
      return fail(false);
    }
    scoresByLabel[label] = v as number;
  }
  // 排名顺序与分数顺序一致
  for (let i = 1; i < rankedStr.length; i++) {
    if (scoresByLabel[rankedStr[i]] > scoresByLabel[rankedStr[i - 1]]) {
      errors.push('ranked order must be consistent with scores order');
      return fail(false);
    }
  }

  // 禁自投
  if (ownLabel && (rankedSet.has(ownLabel) || scoreSet.has(ownLabel))) {
    errors.push('self-vote is prohibited');
    return fail(false);
  }

  // reasons key 合法性
  const reasonsById: Record<string, string> = {};
  if (b.reasons !== undefined) {
    if (!b.reasons || typeof b.reasons !== 'object' || Array.isArray(b.reasons)) {
      errors.push('reasons must be an object');
      return fail(false);
    }
    for (const [label, text] of Object.entries(b.reasons as Record<string, unknown>)) {
      if (!rankedSet.has(label)) {
        errors.push(`reasons has label "${label}" not in ranked`);
        return fail(false);
      }
      if (typeof text !== 'string') {
        errors.push(`reasons["${label}"] must be a string`);
        return fail(false);
      }
      reasonsById[ctx.labelToProposal.get(label)!] = text;
    }
  }

  const rankedIds = rankedStr.map((l) => ctx.labelToProposal.get(l)!);
  const scoresById: Record<string, number> = {};
  for (const [label, v] of Object.entries(scoresByLabel)) {
    scoresById[ctx.labelToProposal.get(label)!] = v;
  }
  return { ok: true, errors, ballot: { voter: ctx.voterId, rankedIds, scoresById, reasonsById } };
}

// ---------------------------------------------------------------------------
// 聚合（§5 Phase 2）
// ---------------------------------------------------------------------------

export interface CandidateScore {
  proposalId: string;
  /** 主分：top-1 票数（等权）。 */
  top1: number;
  /** 次分：Σ 各投票者对该 proposal 的打分。永不替代主分。 */
  score: number;
}

/**
 * 聚合有效票。mapProposal 将 proposal_id 映射到 direction_id（合并后用；
 * 未合并时为恒等映射）。每人每方向的主分只计一次 top-1 映射。
 */
export function aggregateBallots(
  ballots: ValidBallot[],
  mapProposal: (proposalId: string) => string = (id) => id
): Map<string, CandidateScore> {
  const agg = new Map<string, CandidateScore>();
  const ensure = (dir: string): CandidateScore => {
    let c = agg.get(dir);
    if (!c) {
      c = { proposalId: dir, top1: 0, score: 0 };
      agg.set(dir, c);
    }
    return c;
  };
  for (const b of ballots) {
    if (b.rankedIds.length > 0) {
      const dir = mapProposal(b.rankedIds[0]);
      ensure(dir).top1 += 1; // 每人 top-1 只映射一次
    }
    // 次分：每人对每个成员取 max（合并后防重复计权）；未合并时即其打分
    const perDir = new Map<string, number>();
    for (const [pid, s] of Object.entries(b.scoresById)) {
      const dir = mapProposal(pid);
      perDir.set(dir, Math.max(perDir.get(dir) ?? 0, s));
    }
    for (const [dir, s] of perDir) ensure(dir).score += s;
  }
  return agg;
}

export interface RankedCandidate extends CandidateScore {
  rank: number;
}

/** 按 (top1 desc, score desc) 排序。 */
export function rankCandidates(agg: Map<string, CandidateScore>): RankedCandidate[] {
  return [...agg.values()]
    .sort((a, b) => b.top1 - a.top1 || b.score - a.score || (a.proposalId < b.proposalId ? -1 : 1))
    .map((c, i) => ({ ...c, rank: i + 1 }));
}

/**
 * 多数保护（R2-05）：top1 严格大于 50% 有效票的方向禁止被挤出。
 * 返回受保护的 proposal_id/direction_id 集合。
 */
export function majorityProtected(ranked: RankedCandidate[], validVotes: number): Set<string> {
  const out = new Set<string>();
  for (const c of ranked) {
    if (c.top1 > validVotes / 2) out.add(c.proposalId);
  }
  return out;
}

// ---------------------------------------------------------------------------
// quorum 与分母口径（§4.2）
// ---------------------------------------------------------------------------

export interface QuorumCheck {
  ok: boolean;
  reason?: string;
}

/**
 * quorum：|E| ≥ 2 且有效响应数 ≥ max(quorum_min, ceil(|E|/2))。
 * |E| < 2 → 准入时直接 blocked（不存在单模型 completed 分支）。
 */
/**
 * Phase 6 最终确认轮的缺口汇总（纯函数）。
 *
 * 输入为本轮各投票人已解析的缺口（每人自带 gap-N 编号，仅本轮内有效）。
 * 汇总规则：跨投票人取并集、按首次出现顺序重编号、按去空白后的 question
 * 去重、上限 10 条；flag 取或。超出部分截断并由调用方记 parseErrors
 *（本函数通过 `truncated` 告知是否发生截断，不直接写审计）。
 * 注意：输入顺序即投票人顺序（E 顺序），汇总结果与之确定性一致。
 */
export function aggregateConfirmationGaps(
  perVoter: { gaps: InformationGap[]; block: boolean }[],
): { gaps: InformationGap[]; block: boolean; truncated: boolean } {
  const seen = new Set<string>();
  const gaps: InformationGap[] = [];
  let block = false;
  let truncated = false;
  for (const { gaps: voterGaps, block: voterBlock } of perVoter) {
    if (voterBlock) block = true;
    for (const g of voterGaps) {
      const key = g.question.trim();
      if (seen.has(key)) continue;
      seen.add(key);
      if (gaps.length >= 10) {
        truncated = true;
        continue;
      }
      gaps.push({ ...g, id: `gap-${gaps.length + 1}` });
    }
  }
  return { gaps, block, truncated };
}

export function checkQuorum(eligibleCount: number, validResponses: number, quorumMin: number): QuorumCheck {
  if (eligibleCount < 2) {
    return { ok: false, reason: `eligible deliberators ${eligibleCount} < 2` };
  }
  const need = Math.max(quorumMin, Math.ceil(eligibleCount / 2));
  if (validResponses < need) {
    return { ok: false, reason: `valid responses ${validResponses} < quorum ${need}` };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 共识等级计算（Phase 6；分母 = 冻结 E）
// ---------------------------------------------------------------------------

export interface ConsensusInputs {
  /** accept 权重和（等权即人数）。 */
  acceptWeight: number;
  /** 冻结名单 E 的总权重。 */
  frozenWeight: number;
  /** 独立支持：至少一个非作者在同一最终版本 accept（§4.3）。 */
  independentSupport: boolean;
  /** decider 显式授权（低于阈值时）。 */
  deciderAuthorized: boolean;
}

/**
 * 判定顺序互斥：unanimous → supermajority → plurality_decider → null。
 * A=0 永不授予任何共识等级（R2-10）。
 */
export function computeConsensusLevel(inp: ConsensusInputs): ConsensusLevel {
  const { acceptWeight: A, frozenWeight: W_E, independentSupport, deciderAuthorized } = inp;
  if (W_E <= 0) return null;
  if (A === 0) return null; // 零赞成永不授予（R2-10）
  if (!independentSupport) return null; // §4.3 独立支持是必要条件
  if (A === W_E) return 'unanimous'; // E 全体 accept
  if (3 * A >= 2 * W_E) return 'supermajority'; // 2/3 含等号，精确整数运算
  if (deciderAuthorized) return 'plurality_decider';
  return null;
}

// ---------------------------------------------------------------------------
// required_dissent_ids（§6）
// ---------------------------------------------------------------------------

export interface DissentContext {
  /** filtered 方向：id -> top1 票数。 */
  filteredTop1: Map<string, number>;
  /** 胜选方向的 top1 票数。 */
  winnerTop1: number;
  /** 最终被否决的方向 id。 */
  finalRejected: string[];
  /** 被合并的方向 id（不算否决）。 */
  mergedIds: Set<string>;
}

/**
 * required_dissent_ids = {filtered 且 top1 ≥ 70% 胜选者} ∪ {最终被否决} − {被合并}。
 */
export function requiredDissentIds(ctx: DissentContext): string[] {
  const out = new Set<string>();
  const threshold = 0.7 * ctx.winnerTop1;
  for (const [id, top1] of ctx.filteredTop1) {
    if (ctx.mergedIds.has(id)) continue;
    if (top1 >= threshold) out.add(id);
  }
  for (const id of ctx.finalRejected) {
    if (!ctx.mergedIds.has(id)) out.add(id);
  }
  return [...out].sort();
}

// ---------------------------------------------------------------------------
// 合并：代表选择（§5 Phase 3）
// ---------------------------------------------------------------------------

export interface MergeMember {
  proposalId: string;
  top1: number;
  score: number;
}

/**
 * 代表选择规则：top1 票数最高；并列取次分高者；仍并列取 proposal_id 字典序最小。
 * 确定性，无随机。
 */
export function selectRepresentative(members: MergeMember[]): string {
  if (members.length === 0) throw new Error('selectRepresentative: empty members');
  const sorted = [...members].sort(
    (a, b) => b.top1 - a.top1 || b.score - a.score || (a.proposalId < b.proposalId ? -1 : 1)
  );
  return sorted[0].proposalId;
}

// ---------------------------------------------------------------------------
// 结构等价检查（§5 Phase 3；R2-06）
// ---------------------------------------------------------------------------

function normSet(values: string[] | undefined): Set<string> {
  return new Set((values ?? []).map(normalizeText).filter((s) => s.length > 0));
}

export interface StructuralCheck {
  equivalent: boolean;
  /** 缺失或不一致的字段名（任一缺失 → 未证明等价）。 */
  problems: string[];
}

/**
 * 结构等价：goal/constraints/key_actions/numeric_conditions 逐项等价，
 * 且阻断风险的 risk_key 集合一致。任一字段缺失 → 未证明等价（不自动合并）。
 */
export function structuralEquivalent(
  a: ProposalV1,
  b: ProposalV1,
  blockerRiskKeysA: Set<string>,
  blockerRiskKeysB: Set<string>
): StructuralCheck {
  const problems: string[] = [];
  const requireText = (v: string | undefined, name: string): boolean => {
    if (!v || !normalizeText(v)) {
      problems.push(`missing ${name}`);
      return false;
    }
    return true;
  };
  const eqText = (x: string | undefined, y: string | undefined, name: string) => {
    if (!requireText(x, `a.${name}`) || !requireText(y, `b.${name}`)) return;
    if (normalizeText(x!) !== normalizeText(y!)) problems.push(`differ ${name}`);
  };
  const eqSet = (x: string[] | undefined, y: string[] | undefined, name: string) => {
    const sx = normSet(x);
    const sy = normSet(y);
    if (sx.size === 0 || sy.size === 0) {
      problems.push(`missing ${name}`);
      return;
    }
    if (sx.size !== sy.size || ![...sx].every((v) => sy.has(v))) problems.push(`differ ${name}`);
  };
  eqText(a.goal, b.goal, 'goal');
  eqSet(a.constraints, b.constraints, 'constraints');
  eqSet(a.key_actions, b.key_actions, 'key_actions');
  eqSet(a.numeric_conditions, b.numeric_conditions, 'numeric_conditions');
  if (blockerRiskKeysA.size === 0 && blockerRiskKeysB.size === 0) {
    // 双方都无阻断风险：视为一致（不因"缺失"判不等）
  } else if (
    blockerRiskKeysA.size !== blockerRiskKeysB.size ||
    ![...blockerRiskKeysA].every((k) => blockerRiskKeysB.has(k))
  ) {
    problems.push('differ blocker_risk_keys');
  }
  return { equivalent: problems.length === 0, problems };
}

/** cosine 相似度（embedding 提名用）。 */
export function cosineSim(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
