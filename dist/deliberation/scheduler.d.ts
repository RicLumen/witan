/**
 * Quota-aware scheduling (R06).
 *
 * Slice-1 scope, deliberately simple:
 * - Per-participant minimum interval derived from `quota.rpm`.
 * - Per-deliberation total call budget (backstop against runaway loops).
 * - Per-participant daily count; refuse (don't retry) past `quota.rpd`.
 *
 * Limitation (documented, not hidden): two participants sharing one
 * underlying key/endpoint are counted separately. Don't do that in config
 * if you need a shared budget — or rather, do expect it to over-count.
 */
export interface QuotaConfig {
    rpm?: number;
    rpd?: number;
}
export declare class QuotaExceededError extends Error {
    constructor(message: string);
}
export declare class QuotaScheduler {
    private readonly maxTotalCalls;
    private lastCallAt;
    private dayCount;
    private totalCalls;
    constructor(maxTotalCalls?: number);
    private today;
    schedule<T>(key: string, quota: QuotaConfig | undefined, fn: () => Promise<T>): Promise<T>;
    get callsMade(): number;
}
