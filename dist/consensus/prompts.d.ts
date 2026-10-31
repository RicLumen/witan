/**
 * 共识协议 v2 各阶段 prompt 模板。
 *
 * 对应 docs/protocols/consensus-v2.md §5。所有需要模型输出 JSON 的阶段都要求
 * ```json fenced block；host 负责校验（§10 模型产出/host 信封分离）。
 * 每段 prompt 首行带机器可识别的阶段标记（[witan-v2:...]），便于
 * 测试与审计定位，不影响模型理解。
 */
/** Phase 1 独立发言（盲）。 */
export declare function PHASE1_PROMPT(topic: string): string;
export interface BallotMaterial {
    label: string;
    summary: string;
    keyRisks: string;
    appliesWhen: string;
    notAppliesWhen: string;
}
/** Phase 2 摘要盲投。materials 已匿名化；ownLabel 是投票者自己的标签（prompt 中会明确禁止投自己）。 */
export declare function PHASE2_PROMPT(topic: string, materials: BallotMaterial[], ownLabel: string, kTop: number): string;
/** Phase 4 主张者：产出行动草案。 */
export declare function ADVOCATE_PROMPT(topic: string, direction: string, proposalText: string, risks: string): string;
/** Phase 4 批评者：独立审查。blockerIds 是本台账中 severity 为 blocker 的 ID，写入允许列表。 */
export declare function CRITIC_PROMPT(topic: string, direction: string, draftActions: string, riskLedger: string, independent: boolean, blockerIds: readonly string[]): string;
/** Phase 4 修正：主张者修订。 */
export declare function FIX_PROMPT(topic: string, direction: string, criticVerdict: string, draftContent?: string): string;
/** 有界风险处置：完整风险文本、共享约束与当前行动均为待评估材料。 */
export declare function RISK_DISPOSITION_PROMPT(topic: string, material: string, risks: string, mayAccept: boolean): string;
/** Phase 5 decider 选择（M>1）。R-04：dissent 三字段在 schema 中显式要求；
 * 不要求为胜者写 dissent；filtered 阈值按实际胜者票数由 host 在选择后精确计算。 */
export declare function DECIDER_SELECT_PROMPT(topic: string, directions: {
    id: string;
    direction: string;
    actions: string;
    top1: number;
    score: number;
}[], dissentEvidence: string, filteredCandidates: {
    id: string;
    top1: number;
}[]): string;
/** Phase 5 平票子步骤：decider 在平票集合内排序。 */
export declare function TIEBREAK_PROMPT(topic: string, tiedIds: string[]): string;
/** 灰区裁决材料：去标识的完整结构字段 + 风险集合（R-16：无静默截断）。 */
export interface GrayPairMaterial {
    pairId: string;
    a: {
        directionId: string;
        goal: string;
        constraints: string[];
        keyActions: string[];
        numericConditions: string[];
        blockers: string[];
        text: string;
    };
    b: {
        directionId: string;
        goal: string;
        constraints: string[];
        keyActions: string[];
        numericConditions: string[];
        blockers: string[];
        text: string;
    };
}
/** Phase 3 灰区裁决（批量）：pair_id -> verdict + 差异/等价依据（R-16）。 */
export declare function GRAY_ZONE_PROMPT(pairs: GrayPairMaterial[]): string;
/** Phase 6 最终确认。 */
export declare function CONFIRM_PROMPT(topic: string, packageText: string, materialHash: string, risks: string): string;
/** Phase 6 decider 授权（低于阈值时，整场最多 1 次）。 */
export declare function AUTHORIZE_PROMPT(topic: string, packageHash: string, stats: string, dissent: string, packageText?: string, openRisks?: string): string;
