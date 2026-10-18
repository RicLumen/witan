import { QuotaScheduler, QuotaExceededError } from '../deliberation/scheduler.js';
/** token 估算：启发式，非账单口径（见文件头说明）。 */
export const CHARS_PER_TOKEN = 4;
export function estimateTokens(text) {
    return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN));
}
/** provider 内部重试因子：withRetry 默认最多 3 次尝试（§7.3 class 14）。 */
export const PROVIDER_RETRY_FACTOR = 3;
/**
 * 协议固定的每类输出 token 上限（R-01"固定输出上限"）。
 * 超出记入 parseErrors/审计（ providers 不提供输出截断时无法硬截，
 * 故按上界计费，见 §7.3 "usage 缺失按上界计入"）。
 */
export const OUTPUT_CAPS = {
    phase1: 1500, // proposal-v1：≤800字正文 + 结构字段
    phase2: 800, // ballot-v1：top-k 排名 + 打分 + 理由
    tiebreak: 300, // ordered_ids
    gray: 1500, // 逐对 verdicts（批量）
    advocate: 2000, // 行动草案 + 风险处理意见
    critic: 1500, // blocking_unresolved + new_risks + verdict
    fix4: 2000, // Phase 4 修正（主张者修订）
    fixReview4: 1500, // Phase 4 修正复核
    substitute: 1500, // 批评者候补（critic 口径，R-13）
    select: 2000, // decider 选择 + 最终包草案 + dissent
    authorize: 500, // verdict + reason
    riskDisposition: 1000, // 每方向淘汰前一次 + 最终包一次书面风险处置
    confirm: 800, // vote + risk_refs + new_risks
    revise6: 2000, // Phase 6 修订（主张者）
    revise6Review: 1500, // Phase 6 修订复核
};
/** 预算耗尽：内部信号，转为 blocked(budget_exhausted)。 */
export class BudgetExceeded extends Error {
    detail;
    constructor(message, detail) {
        super(message);
        this.detail = detail;
        this.name = 'BudgetExceeded';
    }
}
/**
 * Token 预算：准入原子预留 + 每次尝试预留/结算。
 */
export class TokenBudget {
    cap;
    reservedTotal = 0; // 已预留未结算
    consumedTotal = 0; // 已结算消费（含超时未结算的全额）
    upperBound = 0;
    constructor(cap) {
        this.cap = cap;
        if (!Number.isInteger(cap) || cap <= 0)
            throw new Error(`TokenBudget cap must be a positive integer, got ${cap}`);
    }
    /**
     * 准入：T_upper = Σ logicalMax × RETRY × (inputEst + outputCap)。
     * 超 cap → 抛 BudgetExceeded（调用方在任何生成请求前阻断）。
     * 返回 { upper, nominal } 供结果与审计记录。
     */
    admit(specs) {
        let upper = 0;
        let nominal = 0;
        for (const s of specs) {
            const perAttempt = s.inputEst + OUTPUT_CAPS[s.cls];
            upper += s.logicalMax * PROVIDER_RETRY_FACTOR * perAttempt;
            nominal += s.logicalMax * perAttempt;
        }
        this.upperBound = upper;
        if (upper > this.cap) {
            throw new BudgetExceeded(`token budget admission failed: T_upper=${upper} > cap=${this.cap}`, `T_upper=${upper} tokens (worst case incl. provider retries ×${PROVIDER_RETRY_FACTOR}) exceeds budget_cap_tokens=${this.cap}; no model calls were made`);
        }
        return { upper, nominal };
    }
    /** 每次实际尝试预留。返回 reservation，调用方必须 settle 或 abandon。 */
    reserve(cls, inputTokens) {
        const amount = inputTokens + OUTPUT_CAPS[cls];
        if (this.reservedTotal + this.consumedTotal + amount > this.cap) {
            throw new BudgetExceeded(`token budget exhausted at attempt reservation (class ${cls}, need ${amount})`, `reserved=${this.reservedTotal} consumed=${this.consumedTotal} need=${amount} cap=${this.cap}`);
        }
        this.reservedTotal += amount;
        return { cls, amount };
    }
    /** 结算：按实际（估算）usage 多退少不补。 */
    settle(res, actualTokens) {
        this.reservedTotal -= res.amount;
        this.consumedTotal += Math.min(actualTokens, res.amount);
    }
    /** 放弃结算：无法取消的在途请求，全额计入已消费（§7.3）。 */
    abandon(res) {
        this.reservedTotal -= res.amount;
        this.consumedTotal += res.amount;
    }
    get consumed() {
        return this.consumedTotal;
    }
    get inFlight() {
        return this.reservedTotal;
    }
    get bound() {
        return this.upperBound;
    }
}
/** §7.3 逻辑调用计数硬上限（R-13：各类独立计数器）。 */
export class CallBudget {
    caps;
    counts = new Map();
    constructor(caps) {
        this.caps = caps;
    }
    consume(cls) {
        const n = (this.counts.get(cls) ?? 0) + 1;
        if (n > (this.caps[cls] ?? 0)) {
            throw new BudgetExceeded(`budget exhausted: call class "${cls}" over cap (${this.caps[cls]})`, `call class ${cls}: ${n} > cap ${this.caps[cls]}`);
        }
        this.counts.set(cls, n);
    }
    count(cls) {
        return this.counts.get(cls) ?? 0;
    }
    get total() {
        let t = 0;
        for (const v of this.counts.values())
            t += v;
        return t;
    }
}
function withTimeout(p, ms) {
    let timer;
    let late = false;
    const lateCbs = [];
    const wrapped = p.then((v) => {
        if (timer)
            clearTimeout(timer);
        if (late)
            lateCbs.forEach((cb) => { try {
                cb();
            }
            catch { /* ignore */ } });
        return v;
    }, (e) => {
        if (timer)
            clearTimeout(timer);
        throw e;
    });
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
            late = true;
            resolve(null);
        }, ms);
    });
    return {
        promise: Promise.race([wrapped, timeout]),
        onLate: (cb) => { lateCbs.push(cb); },
    };
}
/**
 * 可观测调用适配层（R-01）：逻辑计数 + token 两层预留 + usage 记录 +
 * 共享配额账本（R-24）+ 超时处理。返回模型文本；失败返回 null（调用方
 * 按阶段语义处理：excluded / invalid / 缺席）。
 */
export async function meteredCall(mctx, cls, providerId, provider, prompt, what, opts = {}) {
    // 1) 逻辑调用计数（§7.3 硬上限）
    mctx.calls.consume(cls);
    // 2) token 预留（执行层）
    const inputTokens = estimateTokens(prompt);
    const res = mctx.tokens.reserve(cls, inputTokens);
    const usage = {
        cls, provider: providerId, inputTokens, outputTokens: 0,
        reserved: res.amount, settled: 0, ok: false,
    };
    mctx.audit.record('attempt_start', { cls, provider: providerId, inputTokens, reserved: res.amount, what });
    const invoke = async () => {
        const messages = [{ role: 'user', content: prompt }];
        const fn = () => provider.chat(messages);
        if (opts.scheduler) {
            return opts.scheduler.schedule(providerId, mctx.quotaOf?.(providerId), fn);
        }
        return fn();
    };
    try {
        let text;
        if (opts.timeoutMs !== undefined) {
            const t = withTimeout(invoke(), opts.timeoutMs);
            t.onLate(() => {
                // 迟到到达：只入审计，不改变已发出的协议结果（R-19）
                usage.late = true;
                mctx.audit.record('late_response', { cls, provider: providerId, what });
            });
            text = await t.promise;
            if (text === null) {
                // 超时：无法取消的在途请求，全额计入已消费（§7.3）
                mctx.tokens.abandon(res);
                usage.settled = res.amount;
                usage.note = 'timeout: reservation consumed in full (in-flight request not cancellable)';
                mctx.usage.push(usage);
                mctx.audit.record('attempt_timeout', { cls, provider: providerId, reserved: res.amount, what });
                mctx.parseErrors.push(`${what}: timed out after ${opts.timeoutMs}ms (counted as absent)`);
                return null;
            }
        }
        else {
            text = await invoke();
        }
        const outputTokens = estimateTokens(text);
        if (outputTokens > OUTPUT_CAPS[cls]) {
            // 输出超上限：无法硬截，按上界计费并显式记录（R-01）
            mctx.parseErrors.push(`${what}: output ~${outputTokens} tokens exceeded class cap ${OUTPUT_CAPS[cls]}, billed at cap`);
            mctx.audit.record('output_overrun', { cls, provider: providerId, outputTokens, cap: OUTPUT_CAPS[cls], what });
        }
        mctx.tokens.settle(res, inputTokens + outputTokens);
        usage.outputTokens = outputTokens;
        usage.settled = Math.min(inputTokens + outputTokens, res.amount);
        usage.ok = true;
        mctx.usage.push(usage);
        mctx.audit.record('attempt_ok', { cls, provider: providerId, inputTokens, outputTokens, what });
        return text;
    }
    catch (err) {
        if (err instanceof QuotaExceededError) {
            // 共享配额账本拒绝：结算输入部分，显式记录（R-24）
            mctx.tokens.settle(res, inputTokens);
            usage.settled = inputTokens;
            usage.note = `quota: ${err.message}`;
            mctx.usage.push(usage);
            mctx.audit.record('attempt_quota', { cls, provider: providerId, what, detail: err.message });
            mctx.parseErrors.push(`${what}: quota exhausted for "${providerId}" (${err.message})`);
            return null;
        }
        // 调用失败：结算输入部分（输出为 0）
        mctx.tokens.settle(res, inputTokens);
        usage.settled = inputTokens;
        usage.note = `failed: ${(err.message ?? 'unknown').slice(0, 200)}`;
        mctx.usage.push(usage);
        mctx.audit.record('attempt_failed', { cls, provider: providerId, what, detail: usage.note });
        mctx.parseErrors.push(`${what}: call failed (${(err.message ?? 'unknown').slice(0, 200)})`);
        return null;
    }
}
export { QuotaScheduler };
