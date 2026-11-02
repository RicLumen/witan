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
import type { AIProvider, ChatMessage, ProviderReceipt } from '../providers/types.js';
import { callWithReceipt } from '../providers/types.js';
import { GatewayUpstreamError } from '../providers/api/gateway.js';
import { GenerationCallError, IncompleteGenerationError } from '../providers/api/stop-reason.js';
import type { QuotaConfig } from '../deliberation/scheduler.js';
import { QuotaScheduler, QuotaExceededError } from '../deliberation/scheduler.js';
import { SecurityFailure } from '../admission/security.js';
import { abortable, currentSignal, throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import { CallTimeoutError, isCallTimeout } from '../providers/deadline.js';
import type { AuditLedger } from './audit.js';

/** token 估算：启发式，非账单口径（见文件头说明）。 */
export const CHARS_PER_TOKEN = 4;
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN));
}

/** provider 内部重试因子：withRetry 默认最多 3 次尝试（§7.3 class 14）。 */
export const PROVIDER_RETRY_FACTOR = 3;

/** 调用类（§7.3 请求清单；R-13 拆分 Phase 4 / Phase 6 修正计数器）。 */
export type CallClass =
  | 'phase1' | 'phase2' | 'tiebreak' | 'gray'
  | 'advocate' | 'critic' | 'fix4' | 'fixReview4' | 'substitute'
  | 'select' | 'authorize' | 'riskDisposition'
  | 'confirm' | 'revise6' | 'revise6Review';

/**
 * 协议固定的每类输出 token 上限（R-01"固定输出上限"）。
 * 超出视为失败尝试，实际估算用量完整计入账本。
 */
export const OUTPUT_CAPS: Record<CallClass, number> = {
  phase1: 1500,      // proposal-v1：≤800字正文 + 结构字段
  phase2: 800,       // ballot-v1：top-k 排名 + 打分 + 理由
  tiebreak: 300,     // ordered_ids
  gray: 1500,        // 逐对 verdicts（批量）
  advocate: 2000,    // 行动草案 + 风险处理意见
  critic: 1500,      // blocking_unresolved + new_risks + verdict
  fix4: 2000,        // Phase 4 修正（主张者修订）
  fixReview4: 1500,  // Phase 4 修正复核
  substitute: 1500,  // 批评者候补（critic 口径，R-13）
  select: 2000,      // decider 选择 + 最终包草案 + dissent
  authorize: 500,    // verdict + reason
  riskDisposition: 1000, // 每方向淘汰前一次 + 最终包一次书面风险处置
  confirm: 800,      // vote + risk_refs + new_risks
  revise6: 2000,     // Phase 6 修订（主张者）
  revise6Review: 1500, // Phase 6 修订复核
};

export interface ClassSpec {
  cls: CallClass;
  /** 逻辑调用上限（§7.3 表格；R-13：fix4 与 revise6 等分开）。 */
  logicalMax: number;
  /** 该类输入 token 估算（按实际 prompt 模板测量）。 */
  inputEst: number;
}

/** 预算耗尽：内部信号，转为 blocked(budget_exhausted)。 */
export class BudgetExceeded extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'BudgetExceeded';
  }
}

/**
 * Token 预算：准入原子预留 + 每次尝试预留/结算。
 */
export class TokenBudget {
  private reservedTotal = 0; // 已预留未结算
  private consumedTotal = 0; // 已结算消费（含超时未结算的全额）
  private upperBound = 0;

  constructor(readonly cap: number) {
    if (!Number.isInteger(cap) || cap <= 0) throw new Error(`TokenBudget cap must be a positive integer, got ${cap}`);
  }

  /**
   * 准入：T_upper = Σ logicalMax × RETRY × (inputEst + outputCap)。
   * 超 cap → 抛 BudgetExceeded（调用方在任何生成请求前阻断）。
   * 返回 { upper, nominal } 供结果与审计记录。
   */
  admit(specs: ClassSpec[]): { upper: number; nominal: number } {
    let upper = 0;
    let nominal = 0;
    for (const s of specs) {
      const perAttempt = s.inputEst + OUTPUT_CAPS[s.cls];
      upper += s.logicalMax * PROVIDER_RETRY_FACTOR * perAttempt;
      nominal += s.logicalMax * perAttempt;
    }
    this.upperBound = upper;
    if (upper > this.cap) {
      throw new BudgetExceeded(
        `token budget admission failed: T_upper=${upper} > consensus_v2.budget_cap_tokens=${this.cap}`,
        `T_upper=${upper} tokens (worst case incl. provider retries ×${PROVIDER_RETRY_FACTOR}) exceeds consensus_v2.budget_cap_tokens=${this.cap}. Raise consensus_v2.budget_cap_tokens to at least ${upper}; no model calls were made`,
      );
    }
    return { upper, nominal };
  }

  /** 每次实际尝试预留。返回 reservation，调用方必须 settle 或 abandon。 */
  reserve(cls: CallClass, inputTokens: number): { cls: CallClass; amount: number } {
    const amount = inputTokens + OUTPUT_CAPS[cls];
    if (this.reservedTotal + this.consumedTotal + amount > this.cap) {
      throw new BudgetExceeded(
        `token budget exhausted at attempt reservation (class ${cls}, need ${amount})`,
        `reserved=${this.reservedTotal} consumed=${this.consumedTotal} need=${amount} consensus_v2.budget_cap_tokens=${this.cap}`
      );
    }
    this.reservedTotal += amount;
    return { cls, amount };
  }

  /** 结算：按实际（估算）usage，包括超额输出。 */
  settle(res: { cls: CallClass; amount: number }, actualTokens: number): void {
    this.reservedTotal -= res.amount;
    this.consumedTotal += actualTokens;
  }

  /** 放弃结算：无法取消的在途请求，全额计入已消费（§7.3）。 */
  abandon(res: { cls: CallClass; amount: number }): void {
    this.reservedTotal -= res.amount;
    this.consumedTotal += res.amount;
  }

  get consumed(): number {
    return this.consumedTotal;
  }
  get inFlight(): number {
    return this.reservedTotal;
  }
  get bound(): number {
    return this.upperBound;
  }
  /** 断点快照：已结算消费 + 准入上界（在途预留恒为 0：阶段边界无在途调用）。 */
  snapshot(): { consumed: number; bound: number } {
    return { consumed: this.consumedTotal, bound: this.upperBound };
  }
  /**
   * 从断点恢复。Fail-closed：消费与上界都不得超过 cap（准入本就会拒绝
   * 上界超 cap 的运行，故超 cap 的快照只能是损坏或伪造）。
   * 在途预留不恢复——阶段边界上不存在在途调用。
   */
  restore(snap: { consumed: number; bound: number }): void {
    if (typeof snap.consumed !== 'number' || !Number.isFinite(snap.consumed) || snap.consumed < 0 || snap.consumed > this.cap) {
      throw new Error(`TokenBudget restore: consumed must be a finite number within [0, ${this.cap}]`);
    }
    if (typeof snap.bound !== 'number' || !Number.isFinite(snap.bound) || snap.bound < 0 || snap.bound > this.cap) {
      throw new Error(`TokenBudget restore: bound must be a finite number within [0, ${this.cap}]`);
    }
    this.consumedTotal = snap.consumed;
    this.upperBound = snap.bound;
  }
}

/** 全部调用类（与 CallBudget caps 的键集一致；断点校验用它拒绝未知类）。 */
export const CALL_CLASSES: readonly CallClass[] = [
  'phase1', 'phase2', 'tiebreak', 'gray',
  'advocate', 'critic', 'fix4', 'fixReview4', 'substitute',
  'select', 'authorize', 'riskDisposition',
  'confirm', 'revise6', 'revise6Review',
];

/** §7.3 逻辑调用计数硬上限（R-13：各类独立计数器）。 */
export class CallBudget {
  private counts = new Map<CallClass, number>();
  constructor(private readonly caps: Record<CallClass, number>) {}
  consume(cls: CallClass): void {
    const n = (this.counts.get(cls) ?? 0) + 1;
    if (n > (this.caps[cls] ?? 0)) {
      throw new BudgetExceeded(
        `budget exhausted: call class "${cls}" over cap (${this.caps[cls]})`,
        `call class ${cls}: ${n} > cap ${this.caps[cls]}`
      );
    }
    this.counts.set(cls, n);
  }
  count(cls: CallClass): number {
    return this.counts.get(cls) ?? 0;
  }
  get total(): number {
    let t = 0;
    for (const v of this.counts.values()) t += v;
    return t;
  }
  /** 断点快照：每类已用计数（纯数据，可 JSON 落盘）。 */
  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }
  /**
   * 从断点恢复计数。Fail-closed：未知类、非整数、负数、超上限一律拒绝——
   * 恢复的预算若被低估，续跑会超发调用；若被高估，续跑会被误拒。
   */
  restore(counts: Record<string, number>): void {
    for (const [cls, n] of Object.entries(counts)) {
      if (!(cls in this.caps)) throw new Error(`CallBudget restore: unknown call class "${cls}"`);
      if (!Number.isInteger(n) || n < 0 || n > this.caps[cls as CallClass]) {
        throw new Error(`CallBudget restore: count for "${cls}" must be an integer within [0, ${this.caps[cls as CallClass]}]`);
      }
      this.counts.set(cls as CallClass, n);
    }
  }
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
  gatewayReported?: { provider?: string; model?: string };
  /**
   * Completed continuation hops copied off the receipt. Each hop's usage
   * stands alone; `reported*` fields are the sum, and only for fields
   * every hop reported.
   */
  hops?: { usage: { input?: number; output?: number; cached?: number; reasoning?: number; basis: 'reported' | 'estimated' | 'unknown' } }[];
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
export async function meteredCall(
  mctx: MeteringCtx,
  cls: CallClass,
  providerId: string,
  provider: AIProvider,
  prompt: string,
  what: string,
  opts: { scheduler?: QuotaScheduler; timeoutMs?: number; docs?: { name: string; content: string }[]; phase?: string; connectionRef?: string; onCallSnapshot?: (snap: { snapshot: import('../admission/manifest.js').CallSnapshot; manifest: import('../admission/manifest.js').DocumentManifest }) => void } = {}
): Promise<string | null> {
  mctx.calls.consume(cls);
  const inputTokens = estimateTokens(prompt);
  const callerSignal = currentSignal();
  const deadline = new AbortController();
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
  const timer = opts.timeoutMs === undefined ? undefined : setTimeout(
    () => deadline.abort(new Error(`timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs
  );

  // The scheduler invokes this callback once per dispatched attempt, including retries.
  const attempt = async (): Promise<string> => {
    throwIfAborted(signal);
    const res = mctx.tokens.reserve(cls, inputTokens);
    // Deterministic attempt identity within one MeteringCtx: same call
    // identity + dispatch ordinal yields the same ID in this context.
    // Across resume the sequence restarts (attemptSeq is not persisted),
    // so a resumed re-dispatch ID is NOT evidence of the same attempt.
    const seqKey = `${cls}:${providerId}:${what}`;
    const seqMap = (mctx.attemptSeq ??= new Map<string, number>());
    const ordinal = (seqMap.get(seqKey) ?? 0) + 1;
    seqMap.set(seqKey, ordinal);
    const usage: AttemptUsage = {
      attemptId: `${seqKey}#${ordinal}`, cls, provider: providerId, inputTokens, outputTokens: 0,
      reserved: res.amount, settled: 0, ok: false,
      ...(opts.connectionRef ? { connectionRef: opts.connectionRef } : {}),
    };
    mctx.audit.record('attempt_start', { cls, provider: providerId, inputTokens, reserved: res.amount, what });
    let visibleOutput = 0;
    let callTimedOut = false;
    const applyReceipt = (r: ProviderReceipt, outputText?: string): void => {
      usage.requestedModel = r.requestedModel;
      usage.reportedModel = r.reportedModel;
      usage.gatewayVisibility = r.source;
      if (typeof r.upstreamReported === 'boolean') usage.upstreamReported = r.upstreamReported;
      if (r.gatewayReported) {
        const provider = typeof r.gatewayReported.provider === 'string' && r.gatewayReported.provider.trim()
          ? r.gatewayReported.provider : undefined;
        const model = typeof r.gatewayReported.model === 'string' && r.gatewayReported.model.trim()
          ? r.gatewayReported.model : undefined;
        if (provider || model) usage.gatewayReported = {
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
        };
      }
      if (typeof r.responseId === 'string' && r.responseId) usage.responseId = r.responseId;
      if (typeof r.attempts === 'number') usage.upstreamAttempts = r.attempts;
      if (Array.isArray(r.hops) && r.hops.length > 0) {
        usage.hops = r.hops.map((hop) => ({
          usage: {
            basis: hop.usage.basis,
            ...(hop.usage.input !== undefined ? { input: hop.usage.input } : {}),
            ...(hop.usage.output !== undefined ? { output: hop.usage.output } : {}),
            ...(hop.usage.cached !== undefined ? { cached: hop.usage.cached } : {}),
            ...(hop.usage.reasoning !== undefined ? { reasoning: hop.usage.reasoning } : {}),
          },
        }));
      }
      // S1 round-1 P2-3: external usage numbers enter the budget only
      // when finite and non-negative; an invalid side falls back to
      // the estimate and is audited, never silently clipped or charged.
      const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
      const invalidSides: string[] = [];
      const take = (side: 'input' | 'output' | 'cached' | 'reasoning', value: unknown): number | undefined => {
        if (value === undefined) return undefined;
        if (!valid(value)) { invalidSides.push(side); return undefined; }
        return value;
      };
      const repInput = r.usage.basis === 'reported' ? take('input', r.usage.input) : undefined;
      const repOutput = r.usage.basis === 'reported' ? take('output', r.usage.output) : undefined;
      const repCached = r.usage.basis === 'reported' ? take('cached', r.usage.cached) : undefined;
      const repReasoning = r.usage.basis === 'reported' ? take('reasoning', r.usage.reasoning) : undefined;
      if (repInput !== undefined) usage.reportedInputTokens = repInput;
      if (repOutput !== undefined) usage.reportedOutputTokens = repOutput;
      if (repCached !== undefined) usage.reportedCachedTokens = repCached;
      if (repReasoning !== undefined) usage.reportedReasoningTokens = repReasoning;
      if (invalidSides.length > 0) {
        mctx.audit.record('receipt_usage_invalid', { cls, provider: providerId, what, sides: invalidSides });
      }
      // No output text means the attempt did not yield an answer
      // (truncated completion). Settle the reported output, or zero
      // when the endpoint omitted it — never estimate from discarded text.
      // outputTokens is the billed completion, reasoning included.
      // visibleOutput is what the class cap compares (see file header).
      const estimated = outputText !== undefined ? estimateTokens(outputText) : 0;
      usage.outputTokens = repOutput ?? estimated;
      const reasoningInOutput = repOutput !== undefined && repReasoning !== undefined && repReasoning <= repOutput
        ? repReasoning
        : 0;
      visibleOutput = repOutput !== undefined ? repOutput - reasoningInOutput : usage.outputTokens;
      usage.usageSource = repInput !== undefined && repOutput !== undefined ? 'reported'
        : repInput !== undefined || repOutput !== undefined ? 'mixed' : outputText !== undefined ? 'estimated' : 'unknown';
    };
    try {
      const messages: ChatMessage[] = [{ role: 'user', content: prompt }];
      // Round-3 item 4: abortable() settles with AbortError as soon as
      // the signal fires, so a SecurityFailure that the provider
      // already produced would be lost to the pause branch. Observe
      // the provider promise BEFORE abortable subscribes (subscription
      // order = microtask order), and let an already-produced security
      // failure win over a concurrent abort. A security failure that
      // arrives only after cancellation was already decided still
      // loses — that race is inherent to prompt cancellation, and the
      // withRetry bypass above covers the synchronous case.
      let securityErr: SecurityFailure | undefined;
      const attemptPromise = callWithReceipt(provider, messages, undefined, {
      signal,
      // The phase ALWAYS travels with the docs (possibly empty), so a
      // restricted provider binds every call's snapshot to participant ×
      // phase — empty-docs calls no longer fall back to phase 'unknown'.
      // Direct providers ignore these options.
      ...(opts.docs !== undefined || opts.phase !== undefined ? { restrictedRead: { docs: opts.docs ?? [], ...(opts.phase ? { phase: opts.phase } : {}) } } : {}),
      ...(opts.onCallSnapshot ? { onCallSnapshot: opts.onCallSnapshot } : {}),
    });
      attemptPromise.catch((err: unknown) => { if (err instanceof SecurityFailure) securityErr = err; });
      let text: string;
      try {
        const reply = await abortable(attemptPromise, signal);
        text = reply.text;
        // S0 §5: receipt fields land on the usage record. Reported
        // usage wins for settlement; anything missing falls back to
        // the estimate (never zero-filled, never fabricated).
        applyReceipt(reply.receipt, text);
      } catch (err) {
        // abortable() throws synchronously when the signal is already
        // aborted, before the observer's microtask ran. Drain microtasks
        // so an already-produced security failure is observed before
        // deciding whether the abort or the security failure wins. Each
        // async wrapper between the provider and this observer costs one
        // microtask turn (currently two: the provider frame plus
        // callWithReceipt); the bound covers several more layers. The
        // drain is microtask-only on purpose: a still-pending provider
        // must never block the abort path, and setTimeout-based drains
        // hang under vi.useFakeTimers (two timeout tests regressed on
        // a macrotask drain). After the bound, the abort wins, exactly
        // as before for genuinely-pending providers.
        for (let i = 0; i < 10 && !securityErr; i++) await Promise.resolve();
        if (securityErr) throw securityErr;
        throw err;
      }
      if (visibleOutput > OUTPUT_CAPS[cls]) {
        mctx.audit.record('output_overrun', {
          cls, provider: providerId, outputTokens: usage.outputTokens, visibleOutputTokens: visibleOutput, cap: OUTPUT_CAPS[cls], what,
        });
        throw new Error(`visible output ~${visibleOutput} tokens exceeded class cap ${OUTPUT_CAPS[cls]}`);
      }
      usage.ok = true;
      return text;
    } catch (err) {
      if (isCallTimeout(err, signal.aborted)) callTimedOut = true;
      usage.note = `failed: ${((err as Error).message ?? 'unknown').slice(0, 200)}`;
      // A truncated completion has no answer text, but the endpoint
      // already reported usage. Settle that. Other failures before a
      // receipt stay unknown. A gateway upstream failure still carries
      // its send count.
      if ((err instanceof IncompleteGenerationError || err instanceof GenerationCallError) && err.receipt) applyReceipt(err.receipt);
      if (err instanceof GatewayUpstreamError) usage.upstreamAttempts = err.attempts;
      usage.usageSource ??= 'unknown';
      usage.gatewayVisibility ??= 'unknown';
      throw err;
    } finally {
      // Unknown usage on an aborted in-flight request is charged at its reservation.
      // Known output (including an overrun) is accounted in full, never clipped.
      // Settlement prefers the receipt's reported input over the estimate.
      usage.settled = signal.aborted ? res.amount : (usage.reportedInputTokens ?? inputTokens) + usage.outputTokens;
      mctx.tokens.settle(res, usage.settled);
      mctx.usage.push(usage);
      mctx.audit.record(usage.ok ? 'attempt_ok' : callTimedOut || signal.aborted ? 'attempt_timeout' : 'attempt_failed', {
        cls, provider: providerId, inputTokens, outputTokens: usage.outputTokens,
        settled: usage.settled, what, ...(usage.note ? { detail: usage.note } : {}),
      });
    }
  };

  try {
    return await withAbortSignal(signal, () => opts.scheduler
      ? opts.scheduler.schedule(providerId, mctx.quotaOf?.(providerId), attempt, signal)
      : attempt());
  } catch (err) {
    if (err instanceof BudgetExceeded) throw err;
    // Security failures are run-fatal: never absorbed as an absent vote.
    if (err instanceof SecurityFailure) throw err;
    // A run-level abort (shutdown, max_duration) is not an absent vote.
    // Returning null here would let the phase keep scheduling calls.
    if (callerSignal?.aborted) throw err;
    if (isCallTimeout(err, deadline.signal.aborted)) {
      const ms = opts.timeoutMs ?? (err instanceof CallTimeoutError ? err.timeoutMs : undefined);
      mctx.parseErrors.push(`${what}: timed out after ${ms ?? 'the call deadline'}ms (counted as absent)`);
    } else if (err instanceof QuotaExceededError) {
      mctx.audit.record('attempt_quota', { cls, provider: providerId, what, detail: err.message });
      mctx.parseErrors.push(`${what}: quota exhausted for "${providerId}" (${err.message})`);
    } else {
      mctx.parseErrors.push(`${what}: call failed (${((err as Error).message ?? 'unknown').slice(0, 200)})`);
    }
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export { QuotaScheduler };
