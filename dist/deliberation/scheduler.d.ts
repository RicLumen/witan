import { type RetryOptions } from '../utils/retry.js';
import type { PersistenceHealth } from '../persistence/health.js';
import { type QuotaSnapshot } from '../persistence/stores.js';
import type { PoolObservation, SubscriptionQuota } from '../config/types.js';
/** Durable quota backing (spec: docs/architecture/persistence.md). */
export interface QuotaPersistence {
    load(): QuotaSnapshot | undefined;
    save(snapshot: QuotaSnapshot): void;
}
export interface QuotaLedgerOptions {
    persistence?: QuotaPersistence;
    health?: PersistenceHealth;
    /** Clock injection for tests (midnight-crossing cases). Defaults to real time. */
    now?: () => Date;
}
export interface QuotaConfig extends SubscriptionQuota {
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
    /** Subscription-pool state learned per ledger key (S4). */
    private pools;
    private writesDisabled;
    private readonly persistence?;
    private readonly health?;
    private readonly nowFn?;
    constructor(opts?: QuotaLedgerOptions);
    private now;
    private nowMs;
    private today;
    private snapshot;
    /** Synchronous durable write; failures propagate (the store marks health failed). */
    private persist;
    /**
     * P1-2: permanently stop writing. Called by the owning JobManager
     * when shutdown() times out — late-settling tasks must not write
     * quota state after the lock moved to a successor. In-memory
     * accounting continues; only the disk write is suppressed.
     */
    disableWrites(): void;
    /** Current pool observation for a ledger key, if any (copy; S4 output reads this). */
    poolObservation(key: string): PoolObservation | undefined;
    cooldown(key: string, ms: number): void;
    acquire(key: string, quota: QuotaConfig | undefined, signal?: AbortSignal | undefined, dispatch?: () => void): Promise<void>;
}
export interface SchedulerOptions extends RetryOptions {
    quotaGroups?: Record<string, string>;
    /**
     * Resume seed (spec: checkpoint-resume): the checkpoint's calls_made.
     * Initializes totalCalls so the call budget continues across resume
     * instead of resetting. The seed itself triggers no charge, and a
     * seed equal to the cap still permits restoring saved outputs —
     * only new attempts are budget-refused. Must be an integer within
     * [0, maxTotalCalls].
     */
    initialCallsMade?: number;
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
