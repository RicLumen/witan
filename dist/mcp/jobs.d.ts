import type { PoolObservation, WitanConfig } from '../config/types.js';
import type { ConsensusResultV2 } from '../consensus/types.js';
import { type DeliberationResult } from '../deliberation/protocol.js';
import { QuotaLedger } from '../deliberation/scheduler.js';
import type { PersistenceHealth } from '../persistence/health.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import { type Checkpoint } from '../deliberation/checkpoint.js';
/** Durable job backing (spec: docs/architecture/persistence.md). */
export interface JobStore {
    load(): Job[];
    save(jobs: Job[]): void;
}
/** Durable checkpoint backing (spec: docs/protocols/checkpoint-resume.md). */
export interface CheckpointStore {
    load(): Checkpoint[];
    save(checkpoints: Checkpoint[]): void;
    delete(jobId: string): void;
}
export interface JobManagerOptions {
    jobStore?: JobStore;
    checkpointStore?: CheckpointStore;
    health?: PersistenceHealth;
    /** Inject the shared quota ledger (e.g. a persistence-backed one). */
    ledger?: QuotaLedger;
}
export type JobStatus = 'running' | 'timeout' | 'completed' | 'partial' | 'blocked' | 'failed';
export interface Job {
    id: string;
    status: JobStatus;
    startedAt: string;
    finishedAt?: string;
    progress: string[];
    /** v1 原生结果（v1 job）。 */
    result?: DeliberationResult;
    /**
     * v2 原生结果（R-20）：带 protocol_version 判别，不经过 v1 适配。
     * v1 job 此字段为空；v2 job 的 result 为空。
     */
    resultV2?: ConsensusResultV2;
    protocol?: 'v1' | 'v2';
    /** Latest checkpoint summary (item 4 slice 1; slice 3 surfaces it as the checkpointed view). Cleared at terminal settlement. */
    checkpoint?: {
        phase: string;
        updated_at: string;
    };
    error?: string;
    /**
     * Security-failure terminal marker (spec §6): set when the run aborted
     * on a SecurityFailure. The checkpoint is voided by terminal settlement
     * and a run carrying this marker permanently refuses resume.
     */
    securityFailed?: boolean;
    /**
     * reasoning_effort diagnostics snapshot (runtime spec §5): one
     * frozen record per participant, captured at run preparation and
     * readable while the job is active; persisted with the job at
     * terminal state under the existing terminal-only contract (never
     * written for active jobs). Absent = not recorded (the run failed
     * before preparation, or the record predates this field) — it is
     * never back-filled or fabricated.
     */
    runtime_metadata?: EffortDiagnostic[];
    /**
     * Settlement-captured subscription-pool observations (S4 MCP
     * projection): ledger keys (`group:<name>` / `participant:<id>`) to
     * the pool observation at terminal settlement, enumerated exactly
     * like the CLI Quota pools section. Captured in settleJob before
     * the terminal record persists, so it survives checkpoint clearing
     * and restart (the store round-trips the whole Job). The KEY LIST
     * is frozen at preparation time (fresh run: config participants;
     * resume: checkpoint frozen roster) — settlement never re-reads
     * config, so a mid-run config change or loss cannot drift or break
     * the capture. Semantics: the pool state as known at settlement
     * from the SHARED ledger — a concurrent job's newer observation for
     * the same pool may already be reflected, and a key with no
     * observation is omitted (same as the CLI section skipping it). A
     * settled job with nothing observed captures {} (captured-but-
     * empty); absent = not recorded (job still running, a record
     * predating this field, or a job that failed before preparation
     * froze any keys) — never back-filled or fabricated.
     */
    quota_pools?: Record<string, PoolObservation>;
}
export interface DeliberateArgs {
    question: string;
    context?: string;
    constraints?: string[];
    candidates?: {
        label: string;
        description?: string;
    }[];
    effort?: 'quick' | 'standard' | 'deep';
    max_duration_ms?: number;
    /** Deliberation protocol: 'v1' (default) or 'v2' (consensus protocol). */
    protocol?: 'v1' | 'v2';
}
/** validateArgs result: omitted effort has been defaulted to standard. */
export interface PreparedDeliberateArgs extends DeliberateArgs {
    effort: 'quick' | 'standard' | 'deep';
}
export declare class JobManager {
    private readonly getConfig;
    private jobs;
    /** Shared across all jobs: per-participant rpm/rpd ledger (R02). */
    private readonly ledger;
    private closing;
    private shutdownTask?;
    /**
     * P1-2: set when shutdown() times out. A manager that timed out can
     * never write again — the lock is released to a successor, and any
     * late-settling task must not overwrite that successor's snapshot.
     */
    private writesDisabled;
    private readonly controllers;
    private readonly tasks;
    /** Item 4 slice 3: set by shutdown(); runs that observe the abort take the pause path, never the failed path. */
    private pausing;
    /** Item 4 slice 3: in-flight pending per running job (v1 and v2). Registered before the engine call, dropped in run()/runResume()'s finally. */
    private readonly pendingHolders;
    /**
     * Item 4 slice 3 fix (astra round 1 P2): per-job scheduler, so a
     * pause flush can seed the resumed run's call budget from the live
     * attempt count (boundary count + in-phase attempts, retries
     * included) instead of the stale boundary count. Registered with
     * the job's scheduler, dropped in the same finally.
     */
    private readonly schedulers;
    /**
     * S4 fix (astra round 1 P1/P2): per-job pool-ledger keys frozen at
     * preparation time — from config participants for a fresh run, from
     * the checkpoint frozen roster for a resume. Settlement reads ONLY
     * this list: it must never re-read the config, because a config
     * deleted or rewritten mid-run would either throw inside the
     * terminal finally (overwriting the real result with failed) or
     * enumerate keys the run never used. Registered with the job's
     * preparation, dropped in the same finally (after settleJob).
     */
    private readonly settlePoolKeys;
    /**
     * S3 round-1 P2: host-level gateway credential state, shared across
     * jobs in this process (keyed by auth dir). Per-run connections +
     * auth are still rebound from each run's config inside
     * gatewayCreateProvider; only the store + TokenManager are reused.
     */
    private readonly gatewaySharedCache;
    private readonly jobStore?;
    private readonly checkpointStore?;
    private readonly health?;
    constructor(getConfig: () => WitanConfig, opts?: JobManagerOptions);
    /** Value for the `persistence` response field; undefined in healthy durable mode. */
    persistenceAnnotation(): 'volatile' | 'failed' | undefined;
    /**
     * Persist the settled terminal set (post-eviction, insertion order).
     * Returns whether the save was confirmed. A disabled writer or a
     * failed save is not a success — callers must not delete checkpoints
     * on an unconfirmed save. Settlement still stands in memory if the
     * write fails: the store marks health failed and a restart decides
     * from disk. After a timed-out shutdown this manager is permanently
     * write-disabled (P1-2): the lock belongs to its successor now.
     */
    private persistFinishedConfirmed;
    /** Oldest terminal jobs beyond the cap, in eviction order (memory only). */
    private evictionCandidates;
    /** Permanently stop this manager (and its quota ledger) from writing. */
    private disableWrites;
    static validateStatusArgs(raw: unknown): string;
    /**
     * Item 4 slice 3: attach a job's in-flight pending to its latest stored
     * boundary checkpoint and re-save it. No stored checkpoint or no
     * pending ⇒ no-op (the boundary checkpoint already on disk is the
     * recovery point). Guarded by the shutdown write-disable flag: after
     * a timed-out shutdown, the older boundary still stands. updated_at
     * is bumped because this IS a new write of the record.
     */
    private flushPauseCheckpoint;
    /**
     * Boundary sink shared by fresh v1, fresh v2, and resume. A disabled
     * writer leaves the previous boundary on disk (P1-2).
     */
    private recordCheckpoint;
    /**
     * Wait for in-flight jobs and child processes. P1-2: if the deadline
     * hits, this manager is permanently write-disabled BEFORE the
     * caller releases the state lock — a late-settling task can then
     * never overwrite the lock successor's snapshot. Resolves once no
     * further disk write is possible; never rejects on timeout. The one
     * rejection is a pause-flush failure (see below): it is reported
     * AFTER cleanup, never instead of it.
     */
    shutdown(timeoutMs?: number): Promise<void>;
    /** Strict argument validation BEFORE any job is created or model called (R06). */
    static validateArgs(raw: unknown): PreparedDeliberateArgs;
    start(rawArgs: unknown): Job;
    get(id: string): Job | undefined;
    /** Evict oldest finished jobs down to cap. Never touches active jobs (R01). */
    private evictFinished;
    /**
     * Item 4 settlement order (P1-4), shared by run() and runResume():
     * (1) evict only jobs whose checkpoints are confirmed deleted — a
     * checkpoint must never outlive its job's durable terminal record,
     * or a later eviction could leave a stale checkpoint to resurrect a
     * terminal job; (2) clear this job's checkpoint summary and save
     * the terminal set with confirmation; (3) only then delete this
     * job's checkpoint. A delete failure here is covered by startup
     * reconciliation (the job stays in the durable terminal set).
     * P1-1: settlement + persistence share one boundary, inside the
     * task and before provider-scope teardown. By the time the outer
     * promise settles, the terminal snapshot is already durable.
     */
    /**
     * Project the shared ledger's pool observations for the
     * preparation-frozen key list (see poolLedgerKeys): one observation
     * per key, skipping keys with no observation. Called only at
     * terminal settlement (see settleJob).
     */
    private captureQuotaPools;
    private settleJob;
    private run;
    /**
     * Item 4 slice 3: resume a checkpointed job. Occupancy is synchronous,
     * BEFORE the first async op (spec P2): a job with a registered task —
     * including a timed-out job whose background run continues — refuses
     * resume, so the same checkpoint can never run twice. Resume never
     * starts a fresh deliberation: no checkpoint, a terminal job, or a
     * missing checkpoint store are all explicit errors, not fallbacks.
     */
    static validateResumeArgs(raw: unknown): string;
    resume(rawArgs: unknown): Job;
    /**
     * Item 4 slice 3: the checkpointed view. Only when NO live job exists
     * for the id and the stored checkpoint validates: the job is
     * checkpointed, not unknown. Returns undefined when there is a live
     * job or no checkpoint; throws on a corrupt checkpoint (fail-closed,
     * never served as an empty state). The view is derived, never
     * written back to jobs.json, and never assigned to Job.status.
     */
    checkpointedView(id: string): {
        job_id: string;
        status: 'checkpointed';
        protocol: 'v1' | 'v2';
        phase: string;
        updated_at: string;
    } | undefined;
    /**
     * Shared task bookkeeping for start() and resume(): the outer catch
     * guards provider-scope teardown failures (a teardown throw after
     * run() settled must still persist the outer terminal transition);
     * the finally drops the task/controller so a settled job never
     * blocks a later resume of the same id.
     */
    private trackTask;
    private runResume;
}
/** Fixed return shape — hosts parse this, not our internals. */
export declare function jobToResult(job: Job, persistence?: 'volatile' | 'failed'): Record<string, unknown>;
export declare const DELIBERATE_TOOL: {
    name: string;
    description: string;
    inputSchema: {
        type: string;
        properties: {
            question: {
                type: string;
                description: string;
            };
            context: {
                type: string;
                description: string;
            };
            constraints: {
                type: string;
                items: {
                    type: string;
                };
                description: string;
            };
            candidates: {
                type: string;
                items: {
                    type: string;
                    properties: {
                        label: {
                            type: string;
                        };
                        description: {
                            type: string;
                        };
                    };
                    required: string[];
                };
                description: string;
            };
            effort: {
                type: string;
                enum: string[];
                description: string;
            };
            max_duration_ms: {
                type: string;
                description: string;
            };
            protocol: {
                type: string;
                enum: string[];
                description: string;
            };
        };
        required: string[];
    };
};
export declare const DELIBERATION_STATUS_TOOL: {
    name: string;
    description: string;
    inputSchema: {
        type: string;
        properties: {
            job_id: {
                type: string;
                description: string;
            };
        };
        required: string[];
    };
};
export declare const RESUME_DELIBERATION_TOOL: {
    name: string;
    description: string;
    inputSchema: {
        type: string;
        properties: {
            job_id: {
                type: string;
                description: string;
            };
        };
        required: string[];
    };
};
