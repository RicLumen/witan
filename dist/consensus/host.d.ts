import type { ConfirmationVote, ConsensusLevel, ProposalV1, ValidBallot } from './types.js';
import type { InformationGap } from '../deliberation/output.js';
/** Markdown lines for a v2 confirmation ballot list. */
export declare function confirmationVoteLines(votes: ConfirmationVote[]): string[];
/** 确定性 JSON 序列化（键排序），用于哈希。 */
export declare function canonicalize(value: unknown): string;
export declare function sha256Hex(input: string): string;
/**
 * material_hash：规范化哈希，覆盖版本号 + 载荷。
 * 随机展示标签、审计事件不进入哈希（§5 Phase 5）。
 */
export declare function materialHash(version: number, payload: unknown): string;
/** 文本规范化：去首尾空白、压缩空白、转小写。 */
export declare function normalizeText(s: string): string;
/** risk_key：风险语义等价键 = 规范化文本哈希（§5 Phase 1）。 */
export declare function riskKey(text: string): string;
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
export declare function validateBallot(raw: unknown, ctx: BallotContext): BallotCheck;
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
export declare function aggregateBallots(ballots: ValidBallot[], mapProposal?: (proposalId: string) => string): Map<string, CandidateScore>;
export interface RankedCandidate extends CandidateScore {
    rank: number;
}
/** 按 (top1 desc, score desc) 排序。 */
export declare function rankCandidates(agg: Map<string, CandidateScore>): RankedCandidate[];
/**
 * 多数保护（R2-05）：top1 严格大于 50% 有效票的方向禁止被挤出。
 * 返回受保护的 proposal_id/direction_id 集合。
 */
export declare function majorityProtected(ranked: RankedCandidate[], validVotes: number): Set<string>;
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
export declare function aggregateConfirmationGaps(perVoter: {
    gaps: InformationGap[];
    block: boolean;
}[]): {
    gaps: InformationGap[];
    block: boolean;
    truncated: boolean;
};
export declare function checkQuorum(eligibleCount: number, validResponses: number, quorumMin: number): QuorumCheck;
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
export declare function computeConsensusLevel(inp: ConsensusInputs): ConsensusLevel;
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
export declare function requiredDissentIds(ctx: DissentContext): string[];
export interface MergeMember {
    proposalId: string;
    top1: number;
    score: number;
}
/**
 * 代表选择规则：top1 票数最高；并列取次分高者；仍并列取 proposal_id 字典序最小。
 * 确定性，无随机。
 */
export declare function selectRepresentative(members: MergeMember[]): string;
export interface StructuralCheck {
    equivalent: boolean;
    /** 缺失或不一致的字段名（任一缺失 → 未证明等价）。 */
    problems: string[];
}
/**
 * 结构等价：goal/constraints/key_actions/numeric_conditions 逐项等价，
 * 且阻断风险的 risk_key 集合一致。任一字段缺失 → 未证明等价（不自动合并）。
 */
export declare function structuralEquivalent(a: ProposalV1, b: ProposalV1, blockerRiskKeysA: Set<string>, blockerRiskKeysB: Set<string>): StructuralCheck;
/** cosine 相似度（embedding 提名用）。 */
export declare function cosineSim(a: number[], b: number[]): number;
