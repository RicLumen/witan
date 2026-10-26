/**
 * Versioned JSON snapshot stores for jobs and quota
 * (spec: docs/architecture/persistence.md).
 *
 * Every file carries schema_version 1. A newer version is a hard
 * startup failure (an old binary must never rewrite a newer format);
 * a corrupt file is likewise fatal — never silently replaced by an
 * empty state, because that would erase facts and reset quota.
 */
import type { Job } from '../mcp/jobs.js';
import type { PersistenceHealth } from './health.js';
import type { PoolObservation } from '../config/types.js';
import { type Checkpoint } from '../deliberation/checkpoint.js';
export declare const SCHEMA_VERSION = 1;
export declare class FileJobStore {
    private readonly path;
    private readonly health?;
    constructor(path: string, health?: PersistenceHealth | undefined);
    /** Load persisted terminal jobs in file (insertion) order. Throws on corruption/version. */
    load(): Job[];
    /** Persist the full terminal-job set (array order = insertion order). */
    save(jobs: Job[]): void;
}
export declare class FileCheckpointStore {
    private readonly path;
    private readonly health?;
    constructor(path: string, health?: PersistenceHealth | undefined);
    /** Load all checkpoints (one per job, latest only) in file order. Throws on corruption/version. */
    load(): Checkpoint[];
    /** Persist the full checkpoint set (one entry per job). */
    save(checkpoints: Checkpoint[]): void;
    /** Delete one job's checkpoint (no-op when absent). Persists the trimmed set. */
    delete(jobId: string): void;
}
export interface QuotaSnapshot {
    schema_version: typeof SCHEMA_VERSION;
    day_counts: Record<string, {
        day: string;
        count: number;
    }>;
    limits: Record<string, {
        rpm?: number;
        rpd?: number;
    }>;
    /** Subscription-pool observations per ledger key (S4; absent in old snapshots = none). */
    pools: Record<string, PoolObservation>;
    last_call_at: Record<string, number>;
    cooldown_until: Record<string, number>;
}
export declare function emptyQuotaSnapshot(): QuotaSnapshot;
export declare class FileQuotaStore {
    private readonly path;
    private readonly health?;
    constructor(path: string, health?: PersistenceHealth | undefined);
    load(): QuotaSnapshot | undefined;
    save(snapshot: QuotaSnapshot): void;
}
