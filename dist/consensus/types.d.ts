import type { InformationGap } from '../deliberation/output.js';
/**
 * 共识协议 v2 的类型与默认配置。
 *
 * 逐字对应 docs/protocols/consensus-v2.md：§5 各阶段 JSON Schema、§9 配置项、
 * §3 运行状态模型。模型产出与 host 信封分离（§10）：模型只产出数据字段，
 * proposal_id / direction_id / material_hash 等一律由 host 附加。
 *
 * R-25：result-v2 是以 status 判别的 union（completed / blocked / deadlock），
 * 互斥字段由类型 + 构造器共同约束，禁止用宽泛 Partial 覆盖终态。
 */
export type Severity = 'blocker' | 'major' | 'minor';
export type RiskStatus = 'open' | 'mitigated' | 'accepted' | 'rejected';
/** Phase 1 模型产出（proposal-v1）。 */
export interface ProposalV1 {
    direction: string;
    proposal: string;
    goal: string;
    constraints: string[];
    key_actions: string[];
    numeric_conditions: string[];
    applies_when: string;
    not_applies_when: string;
    confidence: 'high' | 'medium' | 'low';
    key_risks: {
        text: string;
        severity: Severity;
    }[];
    summary: string;
}
/** host 为 Phase 1 产出附加的信封。 */
export interface ProposalEnvelope {
    proposal_id: string;
    author: string;
    data: ProposalV1;
    risks: RiskRecord[];
}
/** 统一风险台账条目（§5 Phase 4）。 */
export interface RiskRecord {
    source_risk_id: string;
    risk_key: string;
    text: string;
    severity: Severity;
    status: RiskStatus;
    handling?: string;
    linked_actions?: string[];
    /** 处理证据与独立复核只对绑定的行动草案有效。 */
    handling_draft_hash?: string;
    review_draft_hash?: string;
    decision_draft_hash?: string;
    decision_reason?: string;
    actor?: string;
    decided_by?: string;
    origin: string;
}
/**
 * 统一风险处理结构（R-08）：主张者草案与修正**同一 schema**。
 * prompt 与 host 运行时都只认这一个字段，不再有 residual_risks 双轨。
 */
export interface RiskHandlingInput {
    risk_id: string;
    handling: string;
    linked_actions?: string[];
}
/** 书面风险处置；rejected 还须提供明确的不适用证据。 */
export interface RiskDecisionInput {
    risk_id: string;
    decision: 'accepted' | 'rejected';
    reason: string;
    evidence?: string;
}
/** Phase 2 投票动作（ballot-v1）。ranked/scores 用匿名标签，host 负责映射。 */
export interface BallotV1 {
    ranked: string[];
    scores: Record<string, number>;
    reasons?: Record<string, string>;
    reason?: string;
}
/** 校验通过的票（标签已映射为稳定 ID）。 */
export interface ValidBallot {
    voter: string;
    rankedIds: string[];
    scoresById: Record<string, number>;
    reasonsById: Record<string, string>;
}
/** Phase 4 精修方向产出（refined-direction-v1，模型产出部分）。 */
export interface RefinedDirectionV1 {
    direction: string;
    action_items: {
        id: string;
        text: string;
        owner: string;
        risk_refs?: string[];
    }[];
    /** 统一风险处理意见（R-08）：草案与修正同一结构。 */
    risk_handling?: RiskHandlingInput[];
    new_risks?: {
        text: string;
        severity: Severity;
    }[];
}
/** 批评者输出（Phase 4 初审 / 修正复核 / Phase 6 修订复核共用解析）。 */
export interface CriticOutput {
    blocking_unresolved?: string[];
    new_risks?: {
        text: string;
        severity: Severity;
    }[];
    verdict?: 'pass' | 'needs_fix';
}
/** 灰区裁决输出。 */
export type GrayVerdict = 'same' | 'different' | 'uncertain';
/** decider 授权输出。 */
export type AuthorizeVerdict = 'authorize' | 'refuse' | 'undecidable';
/** Phase 5 decider 选择输出（含 §6 dissent 三字段与风险处置）。最终行动包由 host 组装，不在此输出。 */
export interface DeciderSelectOutput {
    selected_direction_id?: string;
    decision_rationale?: string;
    undecidable?: boolean;
    undecidable_reason?: string;
    /** §6：每个被否决/受保护异议方向逐项回应（三字段必填）。 */
    dissent?: {
        direction_id?: string;
        strongest_argument_ref?: string;
        rejected_because?: string;
    }[];
    /**
     * 风险处置（R-11）：仅当 risk_accept_authority=decider 时 accepted 生效；
     * rejected 须附理由。host 逐项校验后应用。
     */
    risk_decisions?: RiskDecisionInput[];
}
/** 共识等级（§3）。 */
export type ConsensusLevel = 'unanimous' | 'supermajority' | 'plurality_decider' | null;
/** 阻塞原因枚举（§3）。 */
export type BlockReason = 'quorum_not_met' | 'no_candidates' | 'budget_exhausted' | 'provider_failure' | 'undecidable' | 'validation_failed';
/** 停止原因（§3 / §6）。校验失败用 validation_failed，不得记成 quorum_failed。 */
export type StopReason = 'confirmed' | 'undecidable' | 'no_actionable_issues' | 'budget_exhausted' | 'round_cap' | 'quorum_failed' | 'validation_failed';
/**
 * One Phase 6 confirmation ballot as tallied.
 * `vote` is what counted. An accept that also set gaps_block_conclusion
 * is stored as abstain; `submitted_vote` keeps the model's own word.
 */
export interface ConfirmationVote {
    voter: string;
    vote: 'accept' | 'reject' | 'abstain';
    submitted_vote: 'accept' | 'reject' | 'abstain';
    reason: string;
    gaps_block_conclusion: boolean;
}
/** 最终行动项（result-v2）。`verification` 可选，缺省时字段不出现。 */
export interface ConsensusActionItem {
    id: string;
    text: string;
    owner: string;
    risk_refs: string[];
    /** How the host can tell this item is done. Omitted when the model did not supply one. */
    verification?: string;
}
/** 最终异议项（result-v2）。 */
export interface ConsensusDissent {
    direction_id: string;
    strongest_argument_ref: string;
    rejected_because: string;
}
/** 结构化审计事件（R-19）：规范事件哈希链，host 计算。 */
export interface AuditEvent {
    seq: number;
    t: string;
    kind: string;
    /** 上一个事件的哈希（创世事件为 'genesis'）。 */
    prev: string;
    hash: string;
    data: Record<string, unknown>;
}
export interface ConsensusAudit {
    events: AuditEvent[];
    chain_head: string;
}
/**
 * 不可变最终包快照（R-14）：确认与哈希针对同一份快照。
 * 任何实质字段变化 → 新版本。快照含关键约束、完整行动字段、
 * 完整风险/处理证据（含正文与 decided_by）。
 */
export interface FinalPackageSnapshot {
    version: number;
    selected_direction_id: string;
    conclusion: string;
    action_items: ConsensusActionItem[];
    key_constraints: {
        goal: string;
        constraints: string[];
        numeric_conditions: string[];
    };
    risks: RiskRecord[];
    dissent: ConsensusDissent[];
}
/**
 * 异议证据引用表条目（R-05）：引用绑定稳定来源、方向、字段。
 * decider 的 strongest_argument_ref 必须解析到此表中的条目。
 */
export interface EvidenceRef {
    /** 如 ev:d-01:reason:2。 */
    ref: string;
    kind: 'ballot_reason' | 'proposal_field' | 'risk';
    direction_id: string;
    /** 去标识投票者标签（如 V1），proposal_field/risk 时为空。 */
    voter_anon?: string;
    /** proposal_field 时为字段名；risk 时为 source_risk_id。 */
    field?: string;
    text: string;
}
interface ConsensusResultBase {
    protocol_version: 'witan-consensus/v2';
    topic: string;
    stop_reason: StopReason;
    conclusion: string;
    confidence: 'high' | 'medium' | 'low' | 'unknown';
    dissent: ConsensusDissent[];
    /** 冻结名单 E（R-19：所有终态保留，不因后续失败消失）。 */
    participants: string[];
    degraded: {
        id: string;
        reason?: string;
        detail?: string;
    }[];
    phases: {
        phase: string;
        status: 'ok' | 'partial' | 'failed' | 'skipped';
        detail?: string;
    }[];
    risks: RiskRecord[];
    parseErrors: string[];
    callsMade: number;
    /** token 账本摘要（R-01）：名义估算 / 上界 / 实际（估算）消耗。 */
    tokenUsage: {
        estimated: number;
        upperBound: number;
        cap: number;
    };
    /** Phase 6 授权调用结果（仅 plurality_decider 路径有值）。 */
    authorized?: 'authorize' | 'refuse' | 'undecidable' | null;
    /**
     * Phase 6 最终确认轮汇总的信息缺口（恒存在；Phase 6 之前终态取 []）。
     * 与 v1 的 DeliberationResult.informationGaps 同一语义；v2 的 flag 为 true
     * 时不改变自身 status 与 action_items（union 无 partial，completed 强制
     * 非空行动项），缺口与 flag 随结果暴露、由 host 按 Phase 1 闭环处理。
     */
    informationGaps: InformationGap[];
    /** 任一最终确认投票人置 true ⇒ true（或聚合）。 */
    gapsBlockConclusion: boolean;
    /**
     * Final-round confirmation ballots (voter, tallied vote, submitted vote, reason).
     * Empty when Phase 6 did not record a ballot. Always present.
     */
    confirmation_votes: ConfirmationVote[];
    audit: ConsensusAudit;
    startedAt: string;
    finishedAt: string;
    /**
     * Attempt ledger (UAA-L15): the records meteredCall appended during
     * this run. CLI and MCP project receipts from this array. Optional
     * only so a result written before the field existed still type-checks
     * at the projection boundary; a run that returns from deliberateV2
     * always sets it. Imported inline so this module does not value-import
     * metering (metering's audit types already depend on this file).
     */
    usage?: import('./metering.js').AttemptUsage[];
}
export interface ConsensusResultCompleted extends ConsensusResultBase {
    status: 'completed';
    consensus_level: 'unanimous' | 'supermajority' | 'plurality_decider';
    selected_direction_id: string;
    decision_rationale: string;
    material_hash: string;
    material_version: number;
    confirmation: {
        round: number;
        A: number;
        W_E: number;
        window_ms: number;
        late_votes: number;
        respondents: number;
    };
    quorum: {
        phase: string;
        respondents: number;
        required: number;
    };
    /** completed 必须带非空行动项（§3）。 */
    action_items: ConsensusActionItem[];
}
export interface ConsensusResultBlocked extends ConsensusResultBase {
    status: 'blocked';
    consensus_level: null;
    block_reason: BlockReason;
    action_items: [];
}
export interface ConsensusResultDeadlock extends ConsensusResultBase {
    status: 'deadlock';
    consensus_level: null;
    block_reason: BlockReason;
    action_items: [];
}
/** result-v2 判别式 union：以 status 区分，互斥字段由类型保证。 */
export type ConsensusResultV2 = ConsensusResultCompleted | ConsensusResultBlocked | ConsensusResultDeadlock;
/** 构造 completed：运行时校验互斥字段（类型之外的第二道锁）。 */
export declare function completedResult(init: Omit<ConsensusResultCompleted, 'status' | 'protocol_version'>): ConsensusResultCompleted;
export declare function blockedResult(init: Omit<ConsensusResultBlocked, 'status' | 'protocol_version' | 'consensus_level' | 'action_items'>): ConsensusResultBlocked;
export declare function deadlockResult(init: Omit<ConsensusResultDeadlock, 'status' | 'protocol_version' | 'consensus_level' | 'action_items'>): ConsensusResultDeadlock;
/**
 * Default cap when `budget_cap_tokens` is omitted. Scales with the
 * deliberator count. A fixed 205000 blocked a normal 3-deliberator run
 * (T_upper 209058 on a ~330-character topic). 100_000 per deliberator
 * admits that run (3 → 300000) and the historical 4-person bound
 * (~253000 → 400000). A longer topic or a larger roster can still
 * exceed it; admission then names `consensus_v2.budget_cap_tokens`
 * and the minimum to set. N is at least 2, the same floor the
 * admission bound uses.
 */
export declare function defaultBudgetCapTokens(deliberators: number): number;
/**
 * Default shortlist size when `K_select` is omitted. A fixed 3 sends
 * every direction to refine in a 3-person first-choice cycle (each
 * proposal has one top-1 vote, so all three are supported). min(3, n-1)
 * keeps one direction out of that cycle. n is at least 2, the same
 * floor admission uses. An explicit K_select is left alone.
 */
export declare function defaultKSelect(deliberators: number): number;
/** §9 配置项。 */
export interface ConsensusV2Config {
    k_top?: number;
    K_select?: number;
    quorum_min?: number;
    dedup_tau_auto?: number;
    dedup_tau_low?: number;
    dedup_model?: string;
    dedup_strict?: boolean;
    refine_rounds?: number;
    require_peer_review?: boolean;
    gray_zone_batch?: boolean;
    confirm_revote_max?: number;
    confirm_window_ms?: number;
    max_pairs?: number;
    risk_accept_authority?: 'decider' | 'user';
    weights?: 'equal';
    budget_cap_tokens?: number;
}
/** §9 默认值（文档字面）。 */
export declare const DEFAULT_CONSENSUS_V2: Required<ConsensusV2Config>;
/** 合并配置与默认值。 */
export declare function resolveConsensusV2Config(cfg?: ConsensusV2Config): Required<ConsensusV2Config>;
/**
 * 配置合法性校验（R-23）。
 * 顺序：先校验原始字段类型（防 YAML 字符串 "false" 等），再合并默认值，
 * 最后对 resolved 配置做交叉字段与范围检查。所有入口（CLI/MCP/直接调用）
 * 共用同一校验。
 */
export declare function validateConsensusV2Config(raw: unknown): void;
export {};
