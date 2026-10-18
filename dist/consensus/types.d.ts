/**
 * 共识协议 v2 的类型与默认配置。
 *
 * 逐字对应 docs/consensus-v2.md：§5 各阶段 JSON Schema、§9 配置项、
 * §3 运行状态模型。模型产出与 host 信封分离（§10）：模型只产出数据字段，
 * proposal_id / direction_id / material_hash 等一律由 host 附加。
 */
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
        severity: 'blocker' | 'major' | 'minor';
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
    severity: 'blocker' | 'major' | 'minor';
    status: 'open' | 'mitigated' | 'accepted' | 'rejected';
    handling?: string;
    linked_actions?: string[];
    actor?: string;
    decided_by?: string;
    origin: string;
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
    residual_risks: {
        source_risk_id: string;
        status: RiskRecord['status'];
        handling?: string;
    }[];
    new_risks?: {
        text: string;
        severity: RiskRecord['severity'];
    }[];
}
/** Phase 6 确认动作（confirmation-v1）。 */
export interface ConfirmationV1 {
    vote: 'accept' | 'reject' | 'abstain';
    risk_refs?: string[];
    new_risks?: {
        text: string;
        severity: RiskRecord['severity'];
    }[];
}
/** 灰区裁决输出。 */
export type GrayVerdict = 'same' | 'different' | 'uncertain';
/** decider 授权输出。 */
export type AuthorizeVerdict = 'authorize' | 'refuse' | 'undecidable';
/** 运行状态（§3）。 */
export type ConsensusStatus = 'completed' | 'blocked' | 'deadlock';
/** 共识等级（§3）。 */
export type ConsensusLevel = 'unanimous' | 'supermajority' | 'plurality_decider' | null;
/** 阻塞原因枚举（§3）。 */
export type BlockReason = 'quorum_not_met' | 'no_candidates' | 'budget_exhausted' | 'provider_failure' | 'undecidable' | 'validation_failed';
/** 停止原因（§6）。 */
export type StopReason = 'confirmed' | 'undecidable' | 'no_actionable_issues' | 'budget_exhausted' | 'round_cap' | 'quorum_failed';
/** 最终行动项（result-v2）。 */
export interface ConsensusActionItem {
    id: string;
    text: string;
    owner: string;
    risk_refs: string[];
}
/** 最终异议项（result-v2）。 */
export interface ConsensusDissent {
    direction_id: string;
    strongest_argument_ref: string;
    rejected_because: string;
}
/** v2 最终结果（result-v2，判别式）。 */
export interface ConsensusResultV2 {
    protocol_version: 'witan-consensus/v2';
    topic: string;
    status: ConsensusStatus;
    consensus_level: ConsensusLevel;
    block_reason?: BlockReason;
    stop_reason: StopReason;
    selected_direction_id?: string;
    decision_rationale?: string;
    authorized?: 'authorize' | 'refuse' | 'undecidable' | null;
    quorum?: {
        phase: string;
        respondents: number;
        required: number;
    };
    material_hash?: string;
    material_version?: number;
    confirmation?: {
        round: number;
        A: number;
        W_E: number;
        window_ms: number;
        late_votes: number;
        respondents: number;
    };
    conclusion: string;
    confidence: 'high' | 'medium' | 'low' | 'unknown';
    action_items: ConsensusActionItem[];
    dissent: ConsensusDissent[];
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
    audit: {
        events: string[];
        chain_head: string;
    };
    startedAt: string;
    finishedAt: string;
}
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
/** 配置合法性校验（范围错误直接抛错）。 */
export declare function validateConsensusV2Config(cfg: ConsensusV2Config): void;
