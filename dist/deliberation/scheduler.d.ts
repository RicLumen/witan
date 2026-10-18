/**
 * Quota-aware scheduling.
 *
 * Two layers:
 * - QuotaLedger: SHARED across jobs (per-participant rpm pacing + rpd
 *   counting). Lives as long as the MCP server. Per-key serialized so
 *   concurrent jobs pace correctly (R02).
 * - QuotaScheduler: per-deliberation. Enforces the single-job total call
 *   budget and delegates pacing/counting to the shared ledger.
 *
 * Limitation (documented): two participants sharing one underlying
 * key/endpoint are counted separately.
 */
export interface QuotaConfig {
    rpm?: number;
    rpd?: number;
}
export declare class QuotaExceededError extends Error {
    constructor(message: string);
}
export declare class QuotaLedger {
    private lastCallAt;
    private dayCount;
    private queues;
    private today;
    /**
     * Reserve one call for `key`. Waits for rpm pacing; throws
     * QuotaExceededError (no retry) when the daily budget is exhausted.
     * Per-key serialized so concurrent jobs can't both slip through.
     */
    acquire(key: string, quota: QuotaConfig | undefined): Promise<void>;
}
export declare class QuotaScheduler {
    private readonly maxTotalCalls;
    private readonly ledger;
    private totalCalls;
    constructor(maxTotalCalls?: number, ledger?: QuotaLedger);
    schedule<T>(key: string, quota: QuotaConfig | undefined, fn: () => Promise<T>): Promise<T>;
    get callsMade(): number;
}
