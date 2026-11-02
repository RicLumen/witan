/**
 * v2 token 预算与可观测调用适配层（R-01 / §7.3 / R-13 / R-24）。
 *
 * 两层预留（§7.3）：
 *  1. 准入层：发起前按 §7.3 请求清单计算 T_upper = Σ a_j·(I_j+O_j)，
 *     a_j = 逻辑上限 × (1 + 各层重试)。provider 内部重试（withRetry 默认
 *     最多 3 次尝试）按因子 3 计入；超 budget_cap_tokens → 零调用直接
 *     blocked(budget_exhausted)。
 *  2. 执行层：每次实际尝试单独预留 (input_est + output_cap)，完成后按
 *     实际（估算）usage 结算，超额完整记账——预留不足直接阻断，不发出
 *     未预留请求。无法取消的在途请求（超时）不结算，全额计入已消费。
 *
 * token 估算：estimateTokens = ceil(chars/4) 是启发式（非账单口径），
 * 对 CJK 偏乐观；上界的保守性来自输出上限 output_cap（协议固定值）
 * 与重试因子。usage 缺失时按上界计入（§7.3）。
 *
 * 输出帽比对可见回答，不比对推理 token。OpenAI 兼容 usage 的
 * completion_tokens 含 reasoning_tokens（deepseek 试点：completion
 * 3557，其中 reasoning 2826）。帽只用 completion − reasoning，且仅当
 * reasoning ≤ completion（否则那份 reasoning 不是子集，帽看完整
 * completion）。结算与账本仍用完整 completion，推理计入账单。
 * T_upper 的 O_j 是 OUTPUT_CAPS（可见回答上限），不为推理另留额度：
 * 推理量在调用前不可知，编一个数要么误拦正常运行，要么仍然不准。
 * 推理在结算时全额计入 consumed，可以超过该次预留；下一次 reserve()
 * 若因此超过 cap 则 fail-closed，不再发新请求。
 *
 * R-13：Phase 4 修正（fix4/fixReview4）与 Phase 6 修订（revise6/revise6Review）
 * 使用独立调用类与计数器，不共用。
 *
 * R-24：meteredCall 经 QuotaScheduler 做共享配额账本排队/记账。
 */
import type { AIProvider } from '../providers/types.js';
import type { QuotaConfig } from '../deliberation/scheduler.js';
import { QuotaScheduler } from '../deliberation/scheduler.js';
import type { AuditLedger } from './audit.js';
/** token 估算：启发式，非账单口径（见文件头说明）。 */
export declare const CHARS_PER_TOKEN = 4;
export declare function estimateTokens(text: string): number;
/** provider 内部重试因子：withRetry 默认最多 3 次尝试（§7.3 class 14）。 */
export declare const PROVIDER_RETRY_FACTOR = 3;
/** 调用类（§7.3 请求清单；R-13 拆分 Phase 4 / Phase 6 修正计数器）。 */
export type CallClass = 'phase1' | 'phase2' | 'tiebreak' | 'gray' | 'advocate' | 'critic' | 'fix4' | 'fixReview4' | 'substitute' | 'select' | 'authorize' | 'riskDisposition' | 'confirm' | 'revise6' | 'revise6Review';
/**
 * 协议固定的每类输出 token 上限（R-01"固定输出上限"）。
 * 超出视为失败尝试，实际估算用量完整计入账本。
 */
export declare const OUTPUT_CAPS: Record<CallClass, number>;
export interface ClassSpec {
    cls: CallClass;
    /** 逻辑调用上限（§7.3 表格；R-13：fix4 与 revise6 等分开）。 */
    logicalMax: number;
    /** 该类输入 token 估算（按实际 prompt 模板测量）。 */
    inputEst: number;
}
/** 预算耗尽：内部信号，转为 blocked(budget_exhausted)。 */
export declare class BudgetExceeded extends Error {
    readonly detail?: string | undefined;
    constructor(message: string, detail?: string | undefined);
}
/**
 * Token 预算：准入原子预留 + 每次尝试预留/结算。
 */
export declare class TokenBudget {
    readonly cap: number;
    private reservedTotal;
    private consumedTotal;
    private upperBound;
    constructor(cap: number);
    /**
     * 准入：T_upper = Σ logicalMax × RETRY × (inputEst + outputCap)。
     * 超 cap → 抛 BudgetExceeded（调用方在任何生成请求前阻断）。
     * 返回 { upper, nominal } 供结果与审计记录。
     */
    admit(specs: ClassSpec[]): {
        upper: number;
        nominal: number;
    };
    /** 每次实际尝试预留。返回 reservation，调用方必须 settle 或 abandon。 */
    reserve(cls: CallClass, inputTokens: number): {
        cls: CallClass;
        amount: number;
    };
    /** 结算：按实际（估算）usage，包括超额输出。 */
    settle(res: {
        cls: CallClass;
        amount: number;
    }, actualTokens: number): void;
    /** 放弃结算：无法取消的在途请求，全额计入已消费（§7.3）。 */
    abandon(res: {
        cls: CallClass;
        amount: number;
    }): void;
    get consumed(): number;
    get inFlight(): number;
    get bound(): number;
    /** 断点快照：已结算消费 + 准入上界（在途预留恒为 0：阶段边界无在途调用）。 */
    snapshot(): {
        consumed: number;
        bound: number;
    };
    /**
     * 从断点恢复。Fail-closed：消费与上界都不得超过 cap（准入本就会拒绝
     * 上界超 cap 的运行，故超 cap 的快照只能是损坏或伪造）。
     * 在途预留不恢复——阶段边界上不存在在途调用。
     */
    restore(snap: {
        consumed: number;
        bound: number;
    }): void;
}
/** 全部调用类（与 CallBudget caps 的键集一致；断点校验用它拒绝未知类）。 */
export declare const CALL_CLASSES: readonly CallClass[];
/** §7.3 逻辑调用计数硬上限（R-13：各类独立计数器）。 */
export declare class CallBudget {
    private readonly caps;
    private counts;
    constructor(caps: Record<CallClass, number>);
    consume(cls: CallClass): void;
    count(cls: CallClass): number;
    get total(): number;
    /** 断点快照：每类已用计数（纯数据，可 JSON 落盘）。 */
    snapshot(): Record<string, number>;
    /**
     * 从断点恢复计数。Fail-closed：未知类、非整数、负数、超上限一律拒绝——
     * 恢复的预算若被低估，续跑会超发调用；若被高估，续跑会被误拒。
     */
    restore(counts: Record<string, number>): void;
}
/** 每次实际尝试的 usage 记录（R-01 可观测；S0 §5 回执字段）。 */
export interface AttemptUsage {
    /**
     * 本次尝试的标识。Deterministic within one MeteringCtx:
     * `${cls}:${provider}:${what}#${ordinal}`, where ordinal counts
     * dispatches of that call identity in this context. It is NOT stable
     * across resume: attemptSeq lives only in memory, and the stage
     * boundary ledger does not carry current-phase usage, so a
     * re-dispatched call after resume restarts numbering. That cannot
     * collide with a persisted record of the same call (the original
     * record was never in the boundary ledger), but IDs must not be
     * treated as globally stable across runs. Restored calls keep their
     * checkpoint-recorded IDs.
     */
    attemptId: string;
    cls: CallClass;
    provider: string;
    /** 连接引用（S2 接线前可能缺失；缺失不等于无连接）。 */
    connectionRef?: string;
    inputTokens: number;
    outputTokens: number;
    /** 预留的上界（input + outputCap）。 */
    reserved: number;
    /** 实际结算（回执用量优先，缺失时为估算）。 */
    settled: number;
    ok: boolean;
    /** 超时后迟到到达（不改变结果，只审计）。 */
    late?: boolean;
    note?: string;
    /** witan 请求时写的模型名。 */
    requestedModel?: string;
    /** 回执里报的模型名；null 表示回执未报（不得回填请求名）。 */
    reportedModel?: string | null;
    /** 回执上报的输入 / 输出 token（仅对应分项有效上报时有值）。 */
    reportedInputTokens?: number;
    reportedOutputTokens?: number;
    /** 回执上报的缓存 / 推理 token（仅有效上报时有值）。 */
    reportedCachedTokens?: number;
    reportedReasoningTokens?: number;
    /** 回执的响应标识（仅回执提供时有值）。 */
    responseId?: string;
    /**
     * usage 来源：reported（结算的输入与输出分项均来自回执）/
     * mixed（仅一侧来自回执，另一侧为估算）/ estimated（两侧均为估算）/
     * unknown（失败且无回执）。单一标签不掩盖混合口径：各分项是否
     * 上报以 reported* 字段的有无为准。
     */
    usageSource?: 'reported' | 'mixed' | 'estimated' | 'unknown';
    /** 回执来源：direct（直连）/ gateway（经网关）/ unknown。 */
    gatewayVisibility?: 'direct' | 'gateway' | 'unknown';
    /**
     * 上游实际发送次数（round-2 fix）：成功路径取回执 attempts，失败
     * 路径取 GatewayUpstreamError.attempts；1 为正常，2 为一次认证
     * 恢复重放。缺失表示传输层无法观测发送次数，不得按 1 回填。
     */
    upstreamAttempts?: number;
    /**
     * Copied from the receipt (UAA-L05). `false` proves the upstream
     * omitted the model; `true` proves it reported one; absent means the
     * transport had no such metadata. Not a display-label enum.
     */
    upstreamReported?: boolean;
    /**
     * Gateway identity headers copied off the receipt
     * (`X-Magpie-Provider` / `X-Magpie-Model`). Not pool verification.
     */
    gatewayReported?: {
        provider?: string;
        model?: string;
    };
    /**
     * Completed continuation hops copied off the receipt. Each hop's usage
     * stands alone; `reported*` fields are the sum, and only for fields
     * every hop reported.
     */
    hops?: {
        usage: {
            input?: number;
            output?: number;
            cached?: number;
            reasoning?: number;
            basis: 'reported' | 'estimated' | 'unknown';
        };
    }[];
}
/** meteredCall 需要的最小运行上下文（避免循环导入）。 */
export interface MeteringCtx {
    calls: CallBudget;
    tokens: TokenBudget;
    usage: AttemptUsage[];
    audit: AuditLedger;
    parseErrors: string[];
    quotaOf?: (providerId: string) => QuotaConfig | undefined;
    /**
     * Per-call-identity dispatch counters, backing deterministic attemptIds.
     * Lazily initialized by meteredCall; callers never set it.
     */
    attemptSeq?: Map<string, number>;
}
/**
 * 可观测调用适配层（R-01）：逻辑计数 + token 两层预留 + usage 记录 +
 * 共享配额账本（R-24）+ 超时处理。返回模型文本；失败返回 null（调用方
 * 按阶段语义处理：excluded / invalid / 缺席）。
 */
export declare function meteredCall(mctx: MeteringCtx, cls: CallClass, providerId: string, provider: AIProvider, prompt: string, what: string, opts?: {
    scheduler?: QuotaScheduler;
    timeoutMs?: number;
    docs?: {
        name: string;
        content: string;
    }[];
    phase?: string;
    connectionRef?: string;
    onCallSnapshot?: (snap: {
        snapshot: import('../admission/manifest.js').CallSnapshot;
        manifest: import('../admission/manifest.js').DocumentManifest;
    }) => void;
}): Promise<string | null>;
export { QuotaScheduler };
