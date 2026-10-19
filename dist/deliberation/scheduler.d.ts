import { type RetryOptions } from '../utils/retry.js';
export interface QuotaConfig {
    rpm?: number;
    rpd?: number;
    /** Explicit shared account group, independent of participant IDs. */
    group?: string;
}
export declare class QuotaExceededError extends Error {
    constructor(message: string);
}
export declare class QuotaLedger {
    private lastCallAt;
    private dayCount;
    private queues;
    private cooldownUntil;
    private limits;
    cooldown(key: string, ms: number): void;
    acquire(key: string, quota: QuotaConfig | undefined, signal?: AbortSignal | undefined, dispatch?: () => void): Promise<void>;
}
export interface SchedulerOptions extends RetryOptions {
    quotaGroups?: Record<string, string>;
}
export declare class QuotaScheduler {
    private readonly maxTotalCalls;
    private readonly ledger;
    private readonly options;
    private totalCalls;
    private reservations;
    constructor(maxTotalCalls?: number, ledger?: QuotaLedger, options?: SchedulerOptions);
    schedule<T>(participant: string, quota: QuotaConfig | undefined, fn: () => Promise<T>, signal?: AbortSignal | undefined): Promise<T>;
    get callsMade(): number;
}
