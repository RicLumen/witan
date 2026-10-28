/**
 * Async deliberation jobs for the MCP `deliberate` tool.
 *
 * Rationale: a 2-round debate takes minutes; MCP hosts time out long
 * synchronous tool calls. `deliberate` starts a job and returns a job_id
 * immediately; `deliberation_status` polls for the fixed-shape result.
 *
 * max_duration_ms is a server-side budget (not the host transport timeout).
 * If the budget expires first, the job is marked 'timeout' but the
 * background run continues — a later poll picks up the real result when it
 * lands. We never fake a result to meet the budget.
 *
 * Lifecycle (R01/R05): only TERMINAL jobs (completed/partial/blocked/failed)
 * are ever evicted. 'running' and 'timeout' are active and always queryable.
 * Two separate caps: max concurrent running jobs (new work is rejected when
 * full) and max stored finished jobs (oldest finished evicted first).
 */
import { randomUUID } from 'node:crypto';
import type { PoolObservation, WitanConfig } from '../config/types.js';
import type { ConsensusResultV2 } from '../consensus/types.js';
import { deliberate, type DeliberationResult } from '../deliberation/protocol.js';
import { collectV1Receipts } from '../deliberation/output.js';
import { QuotaLedger, QuotaScheduler } from '../deliberation/scheduler.js';
import { throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import { withProviderScope } from '../providers/factory.js';
import { gatewayCreateProvider, type GatewaySharedState } from '../gateway/create-provider.js';
import { killAllCliChildren } from '../providers/cli/base.js';
import type { PersistenceHealth } from '../persistence/health.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import { ResumeRefusedError, validateCheckpoint, type Checkpoint, type PendingStage } from '../deliberation/checkpoint.js';
import { SecurityFailure } from '../admission/security.js';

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
  checkpoint?: { phase: string; updated_at: string };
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
  candidates?: { label: string; description?: string }[];
  effort?: 'quick' | 'standard' | 'deep';
  max_duration_ms?: number;
  /** Deliberation protocol: 'v1' (default) or 'v2' (consensus protocol). */
  protocol?: 'v1' | 'v2';
}

const EFFORT_ROUNDS: Record<string, number> = { quick: 1, standard: 2, deep: 3 };
const DEFAULT_BUDGET_MS = 15 * 60 * 1000;
const MAX_BUDGET_MS = 60 * 60 * 1000; // setTimeout ceiling is ~24.8d; 1h is our product cap
const MAX_RUNNING_JOBS = 10;
const MAX_FINISHED_JOBS = 100;

const TERMINAL: ReadonlySet<JobStatus> = new Set(['completed', 'partial', 'blocked', 'failed']);

/**
 * S4: derive the pool-ledger key list for a run from one participant
 * roster — `group:<name>` for grouped participants, `participant:<id>`
 * otherwise, deduped, in roster order. The CLI Quota pools section
 * enumerates the same way. Callers pass the PREPARATION-time roster
 * (config participants for a fresh run, checkpoint frozen roster for
 * a resume); the list is frozen then, never re-derived at settlement.
 */
function poolLedgerKeys(participants: Array<{ id: string; quota_group?: string }>): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const { id, quota_group } of participants) {
    const key = quota_group !== undefined ? `group:${quota_group}` : `participant:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

export class JobManager {
  private jobs = new Map<string, Job>();
  /** Shared across all jobs: per-participant rpm/rpd ledger (R02). */
  private readonly ledger: QuotaLedger;
  private closing = false;
  private shutdownTask?: Promise<void>;
  /**
   * P1-2: set when shutdown() times out. A manager that timed out can
   * never write again — the lock is released to a successor, and any
   * late-settling task must not overwrite that successor's snapshot.
   */
  private writesDisabled = false;
  private readonly controllers = new Map<string, AbortController>();
  private readonly tasks = new Map<string, Promise<void>>();
  /** Item 4 slice 3: set by shutdown(); runs that observe the abort take the pause path, never the failed path. */
  private pausing = false;
  /** Item 4 slice 3: in-flight pending per running job (v1 and v2). Registered before the engine call, dropped in run()/runResume()'s finally. */
  private readonly pendingHolders = new Map<string, { current: PendingStage | undefined }>();
  /**
   * Item 4 slice 3 fix (astra round 1 P2): per-job scheduler, so a
   * pause flush can seed the resumed run's call budget from the live
   * attempt count (boundary count + in-phase attempts, retries
   * included) instead of the stale boundary count. Registered with
   * the job's scheduler, dropped in the same finally.
   */
  private readonly schedulers = new Map<string, QuotaScheduler>();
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
  private readonly settlePoolKeys = new Map<string, string[]>();
  /**
   * S3 round-1 P2: host-level gateway credential state, shared across
   * jobs in this process (keyed by auth dir). Per-run connections +
   * auth are still rebound from each run's config inside
   * gatewayCreateProvider; only the store + TokenManager are reused.
   */
  private readonly gatewaySharedCache = new Map<string, GatewaySharedState>();
  private readonly jobStore?: JobStore;
  private readonly checkpointStore?: CheckpointStore;
  private readonly health?: PersistenceHealth;

  constructor(private readonly getConfig: () => WitanConfig, opts: JobManagerOptions = {}) {
    this.ledger = opts.ledger ?? new QuotaLedger();
    this.jobStore = opts.jobStore;
    this.checkpointStore = opts.checkpointStore;
    this.health = opts.health;
    if (this.jobStore) {
      // Restore terminal jobs (array order = insertion order, which is
      // also the eviction tie-break). Running jobs are never persisted:
      // after a restart they honestly do not exist.
      const restored = this.jobStore.load().filter((j) => TERMINAL.has(j.status));
      // Item 4: reconcile checkpoints against the FULL loaded terminal
      // set BEFORE any trim — a checkpoint whose job is terminal must
      // never survive to resurrect it. Corrupt checkpoints fail
      // startup, like corrupt jobs/quota (never serve from empty state).
      if (this.checkpointStore) {
        const terminalIds = new Set(restored.map((j) => j.id));
        const checkpoints = this.checkpointStore.load();
        if (checkpoints.some((c) => terminalIds.has(c.job_id))) {
          this.checkpointStore.save(checkpoints.filter((c) => !terminalIds.has(c.job_id)));
        }
      }
      for (const job of restored.slice(-MAX_FINISHED_JOBS)) this.jobs.set(job.id, job);
    }
  }

  /** Value for the `persistence` response field; undefined in healthy durable mode. */
  persistenceAnnotation(): 'volatile' | 'failed' | undefined {
    return this.health?.annotation();
  }

  /**
   * Persist the settled terminal set (post-eviction, insertion order).
   * Terminal settlement is a system observation, not a caller
   * mutation: it stands in memory even if this write fails — the
   * store marks health failed (halting further mutations) and a
   * restart decides from disk. After a timed-out shutdown this
   * manager is permanently write-disabled (P1-2): the lock belongs
   * to its successor now.
   */
  private persistFinished(): void {
    if (!this.jobStore || this.writesDisabled) return;
    const finished = [...this.jobs.values()].filter((j) => TERMINAL.has(j.status));
    try {
      this.jobStore.save(finished);
    } catch {
      // Already recorded by health.fail inside the store.
    }
  }

  /**
   * Item 4: like persistFinished, but reports whether the save was
   * confirmed. A disabled writer or a failed save is NOT a success —
   * the caller must not delete checkpoints on an unconfirmed save.
   */
  private persistFinishedConfirmed(): boolean {
    if (!this.jobStore || this.writesDisabled) return false;
    const finished = [...this.jobs.values()].filter((j) => TERMINAL.has(j.status));
    try {
      this.jobStore.save(finished);
      return true;
    } catch {
      return false; // Already recorded by health.fail inside the store.
    }
  }

  /** Oldest terminal jobs beyond the cap, in eviction order (memory only). */
  private evictionCandidates(): Job[] {
    const finished = [...this.jobs.values()]
      .filter((j) => TERMINAL.has(j.status))
      .sort((a, b) => (a.finishedAt ?? a.startedAt).localeCompare(b.finishedAt ?? b.startedAt));
    return finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS));
  }

  /** Permanently stop this manager (and its quota ledger) from writing. */
  private disableWrites(): void {
    this.writesDisabled = true;
    this.ledger.disableWrites();
  }

  static validateStatusArgs(raw: unknown): string {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        typeof (raw as Record<string, unknown>).job_id !== 'string' ||
        !(raw as { job_id: string }).job_id.trim()) {
      throw new Error('deliberation_status: job_id must be a non-empty string');
    }
    return (raw as { job_id: string }).job_id;
  }

  /**
   * Wait for in-flight jobs and child processes. P1-2: if the deadline
   * hits, this manager is permanently write-disabled BEFORE the
   * caller releases the state lock — a late-settling task can then
   * never overwrite the lock successor's snapshot. Resolves once no
   * further disk write is possible; never rejects on timeout. The one
   * rejection is a pause-flush failure (see below): it is reported
   * AFTER cleanup, never instead of it.
   */
  /**
   * Item 4 slice 3: attach a job's in-flight pending to its latest stored
   * boundary checkpoint and re-save it. No stored checkpoint or no
   * pending ⇒ no-op (the boundary checkpoint already on disk is the
   * recovery point). Guarded by the shutdown write-disable flag: after
   * a timed-out shutdown, the older boundary still stands. updated_at
   * is bumped because this IS a new write of the record.
   */
  private flushPauseCheckpoint(job: Job): void {
    if (!this.checkpointStore || this.writesDisabled) return;
    const stored = this.checkpointStore.load().find((c) => c.job_id === job.id);
    if (!stored) return;
    const pending = this.pendingHolders.get(job.id)?.current;
    if (!pending) return;
    // Item 4 slice 3 fix (astra round 1 P2): the flushed checkpoint's
    // calls_made must cover the pending's settled calls, or the resumed
    // run's budget seed under-counts them. The job's live scheduler
    // total is exact (boundary + in-phase attempts, retries included);
    // without a registered scheduler (e.g., a pre-fix job) fall back
    // to the boundary count. In-flight-at-pause attempts stay
    // double-counted on re-issue — the spec's documented exception,
    // same as the crash path.
    const callsMade = this.schedulers.get(job.id)?.callsMade ?? stored.calls_made;
    const kept = this.checkpointStore.load().filter((c) => c.job_id !== job.id);
    this.checkpointStore.save([...kept, { ...stored, pending, calls_made: callsMade, updated_at: new Date().toISOString() }]);
  }

  shutdown(timeoutMs = 5000): Promise<void> {
    this.closing = true;
    // Item 4 slice 3 (pause semantics, working decision): running jobs
    // are paused, not failed. This whole sequence runs synchronously
    // before the first await, so no engine emission can interleave
    // between the flush and the abort: each live job's latest boundary
    // checkpoint is flushed with its in-flight pending (v1 and v2
    // holders alike; a job with no holder yet falls back to its
    // boundary checkpoint as the recovery point). Jobs deliberately
    // STAY in the map: a job that
    // completes normally despite the abort still settles terminal and
    // persists its result; deleting it first would lose the result and
    // let settlement delete the flushed checkpoint. Runs that observe
    // the abort take the pause path in their catch (no failed marking,
    // no terminal settlement), and after the process exits the restart
    // sees only the flushed checkpoint (running jobs are never
    // persisted). A job with no checkpoint yet simply has no recovery
    // point (same as a crash before preflight).
    this.pausing = true;
    // Item 4 slice 3 fix (astra round 1 P2): a flush failure for one
    // job must not abort the whole shutdown (remaining flushes, all
    // controller aborts, and the bounded cleanup would never run).
    // Collect per-job failures, run the full sequence, then report
    // them as one rejection after cleanup. The server logs shutdown
    // rejections and exits non-zero, so a lost pause point is loud.
    const flushErrors: { job: string; message: string }[] = [];
    for (const job of [...this.jobs.values()].filter((j) => !TERMINAL.has(j.status))) {
      try {
        this.flushPauseCheckpoint(job);
      } catch (err) {
        // Item 4 slice 3 fix (astra round 2 P2, hardened round 3):
        // normalizing the error must never throw itself — `(err as
        // Error).message` throws on null/undefined, and even
        // `instanceof Error` can throw on a Proxy with a throwing
        // getPrototypeOf trap (or a throwing message getter). The
        // normalization therefore gets its own try/catch: no thrown
        // value, however adversarial, may escape this branch and skip
        // the controller aborts below.
        let message: string;
        try {
          message = err instanceof Error
            ? err.message
            : typeof err === 'string' && err
              ? err
              : 'unknown error';
          // An Error subclass could carry a non-string message without
          // throwing; the reject site below interpolates it, so pin the
          // type here rather than trusting the declared type.
          if (typeof message !== 'string') message = 'unknown error';
        } catch {
          message = 'unknown error';
        }
        flushErrors.push({ job: job.id, message });
      }
    }
    for (const controller of this.controllers.values()) controller.abort(new Error('Server is shutting down; job paused for resume'));
    return this.shutdownTask ??= new Promise<void>((resolve, reject) => {
      const finish = (timedOut: boolean) => {
        if (timedOut) this.disableWrites();
        if (flushErrors.length > 0) {
          reject(new Error(`shutdown: pause checkpoint flush failed for ${flushErrors.map((e) => `${e.job} (${e.message})`).join(', ')}`));
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => finish(true), timeoutMs);
      Promise.all([Promise.allSettled([...this.tasks.values()]), killAllCliChildren()])
        .then(() => { clearTimeout(timer); finish(false); }, () => { clearTimeout(timer); finish(true); });
    });
  }

  /** Strict argument validation BEFORE any job is created or model called (R06). */
  static validateArgs(raw: unknown): DeliberateArgs {
    const errors: string[] = [];
    const err = (m: string) => errors.push(m);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('deliberate: arguments must be an object');
    }
    const a = raw as Record<string, unknown>;

    if (typeof a.question !== 'string' || !a.question.trim()) {
      err('question: required non-empty string');
    }
    if (a.context !== undefined && typeof a.context !== 'string') {
      err('context: must be a string');
    }
    if (a.constraints !== undefined) {
      if (!Array.isArray(a.constraints) || a.constraints.some((c) => typeof c !== 'string')) {
        err('constraints: must be an array of strings');
      }
    }
    if (a.candidates !== undefined) {
      const candidates = a.candidates;
      if (!Array.isArray(candidates)) {
        err('candidates: must be an array');
      } else {
        candidates.forEach((c, i) => {
          const entry = c as Record<string, unknown>;
          const label = entry?.label;
          if (!c || typeof c !== 'object' || typeof label !== 'string' || !label.trim()) {
            err(`candidates[${i}]: must be an object with a non-empty string label`);
          } else if (entry.description !== undefined && typeof entry.description !== 'string') {
            err(`candidates[${i}].description: must be a string`);
          }
        });
      }
    }
    if (a.effort !== undefined) {
      // Strict enum check — immune to prototype-chain names like "toString" (R06).
      if (typeof a.effort !== 'string' || !Object.prototype.hasOwnProperty.call(EFFORT_ROUNDS, a.effort)) {
        err('effort: must be one of quick|standard|deep');
      }
    }
    if (a.max_duration_ms !== undefined) {
      if (typeof a.max_duration_ms !== 'number' || !Number.isFinite(a.max_duration_ms) ||
          a.max_duration_ms <= 0) {
        err('max_duration_ms: must be a positive finite number');
      } else if (a.max_duration_ms > MAX_BUDGET_MS) {
        err(`max_duration_ms: exceeds product cap of ${MAX_BUDGET_MS}ms`);
      }
    }
    if (a.protocol !== undefined && a.protocol !== 'v1' && a.protocol !== 'v2') {
      err('protocol: must be one of v1|v2');
    }
    if (errors.length > 0) {
      throw new Error(`deliberate: invalid arguments: ${errors.join('; ')}`);
    }
    return {
      question: (a.question as string).trim(),
      context: a.context as string | undefined,
      constraints: a.constraints as string[] | undefined,
      candidates: a.candidates as DeliberateArgs['candidates'],
      effort: (a.effort as DeliberateArgs['effort']) ?? 'standard',
      max_duration_ms: a.max_duration_ms as number | undefined,
      protocol: (a.protocol as DeliberateArgs['protocol']) ?? 'v1',
    };
  }

  start(rawArgs: unknown): Job {
    if (this.closing) throw new Error('deliberate: server is shutting down; new jobs are rejected');
    this.health?.assertWritable('deliberate');
    const args = JobManager.validateArgs(rawArgs);

    const running = [...this.jobs.values()].filter((j) => !TERMINAL.has(j.status)).length;
    if (running >= MAX_RUNNING_JOBS) {
      throw new Error(
        `deliberate: server is at capacity (${MAX_RUNNING_JOBS} active jobs). Wait for one to finish and retry.`
      );
    }

    const job: Job = {
      id: `witan-${randomUUID()}`,
      status: 'running',
      startedAt: new Date().toISOString(),
      progress: ['job created'],
    };
    this.jobs.set(job.id, job);

    const budgetMs = args.max_duration_ms ?? DEFAULT_BUDGET_MS;
    const budgetTimer = setTimeout(() => {
      if (job.status === 'running') {
        job.status = 'timeout';
        job.progress.push(`server-side budget exceeded (${budgetMs}ms); background run continues, poll again for the real result`);
      }
    }, budgetMs);
    (budgetTimer as unknown as { unref?: () => void }).unref?.();

    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    const task = withAbortSignal(controller.signal, () => withProviderScope(() => this.run(job, args, budgetTimer, controller.signal)));
    // The task settles inside run(): terminal state, final progress and
    // eviction are persisted in run()'s finally, BEFORE the provider
    // scope tears down — a poll that observes a terminal status must
    // never find the snapshot missing from disk (P1-1).
    this.trackTask(job, task);
    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** Evict oldest finished jobs down to cap. Never touches active jobs (R01). */
  private evictFinished(): void {
    const finished = [...this.jobs.values()]
      .filter((j) => TERMINAL.has(j.status))
      .sort((a, b) => (a.finishedAt ?? a.startedAt).localeCompare(b.finishedAt ?? b.startedAt));
    while (finished.length > MAX_FINISHED_JOBS) {
      const oldest = finished.shift()!;
      this.jobs.delete(oldest.id);
    }
  }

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
  private captureQuotaPools(keys: string[]): Record<string, PoolObservation> {
    // Takes ONLY the preparation-frozen key list: no config read here,
    // so a mid-run config change or loss cannot drift or throw the
    // capture (astra round 1 P1/P2). poolObservation is a pure Map
    // read, so capture itself cannot fail the terminal settlement.
    const pools: Record<string, PoolObservation> = {};
    for (const key of keys) {
      const obs = this.ledger.poolObservation(key);
      if (obs !== undefined) pools[key] = obs;
    }
    return pools;
  }

  private settleJob(job: Job): void {
    if (this.checkpointStore && !this.writesDisabled) {
      for (const candidate of this.evictionCandidates()) {
        try {
          this.checkpointStore.delete(candidate.id);
          this.jobs.delete(candidate.id);
        } catch {
          // Retain the candidate: its checkpoint still exists, so it
          // must stay in the durable set.
        }
      }
    } else if (!this.checkpointStore) {
      this.evictFinished();
    }
    // Note: the settlement checkpoint delete below is already gated:
    // persistFinishedConfirmed() returns false when writes are disabled.
    if (TERMINAL.has(job.status)) {
      job.checkpoint = undefined;
      // S4 MCP projection: capture pool observations BEFORE the
      // terminal record persists — after settlement the group mapping
      // is gone from the job record and the checkpoint is cleared, so
      // this is the only moment the projection can be built. The key
      // list is the preparation-frozen one (never a settle-time config
      // re-read — see settlePoolKeys). Set-once: a late second settle
      // must not re-read the shared ledger (its pools may since reflect
      // another job's observations). No frozen keys (job failed before
      // preparation) means no capture: absent, never fabricated.
      const frozenKeys = this.settlePoolKeys.get(job.id);
      if (frozenKeys !== undefined) job.quota_pools ??= this.captureQuotaPools(frozenKeys);
      if (this.persistFinishedConfirmed() && this.checkpointStore) {
        try {
          this.checkpointStore.delete(job.id);
        } catch {
          // Startup reconciliation deletes it (job is terminal on disk).
        }
      }
    }
  }

  private async run(job: Job, args: DeliberateArgs, budgetTimer: NodeJS.Timeout, signal: AbortSignal): Promise<void> {
    const push = (e: string) => job.progress.push(e);
    // reasoning_effort snapshot (runtime spec §5): the protocol hands
    // it over at run preparation; set-once, so nothing later in the
    // run can rewrite the preparation-time record.
    const onEffortDiagnostics = (diags: EffortDiagnostic[]) => {
      job.runtime_metadata ??= [...diags];
    };
    try {
      const config = this.getConfig();
      const { validateConfig } = await import('../config/loader.js');
      throwIfAborted(signal);
      validateConfig(config);
      const quotaGroups = Object.fromEntries(Object.entries(config.participants)
        .filter(([, participant]) => participant.quota_group !== undefined)
        .map(([id, participant]) => [id, participant.quota_group!]));
      const scheduler = new QuotaScheduler(200, this.ledger, { signal, quotaGroups });
      this.schedulers.set(job.id, scheduler);
      // S4 fix (astra round 1 P1/P2): freeze the capture key list now,
      // from the same preparation-time config the engine uses — never
      // re-derived at settlement.
      this.settlePoolKeys.set(job.id, poolLedgerKeys(Object.entries(config.participants)
        .map(([id, participant]) => ({ id, quota_group: participant.quota_group }))));

      const topic = buildTopic(args);
      // Item 4 slice 3: the holder exposes this run's in-flight pending
      // so shutdown() can flush it (pause semantics). Registered before
      // the protocol dispatch, dropped in run()'s finally below.
      const pendingHolder: { current: PendingStage | undefined } = { current: undefined };
      this.pendingHolders.set(job.id, pendingHolder);
      if (args.protocol === 'v2') {
        const { deliberateV2 } = await import('../consensus/protocol.js');
        // Item 4 slice 3: v2 jobs checkpoint exactly like v1 (slice 2
        // deliberately left the JobManager wiring out; without this a
        // v2 job could never resume through the MCP layer).
        const checkpointStore = this.checkpointStore;
        // R-24：v2 走与 v1 同一共享配额账本（rpm/rpd 跨 job 统一记账）
        const v2 = await deliberateV2(topic, config, {
          onEvent: push,
          scheduler,
          onEffortDiagnostics,
          pendingHolder,
          // S3 follow-up: MCP jobs resolve gateway participants through
          // the same host-side context as the CLI paths (undefined for
          // connection-less configs, leaving the default factory alone).
          createProvider: gatewayCreateProvider(config, this.gatewaySharedCache),
          checkpointJobId: checkpointStore ? job.id : undefined,
          onCheckpoint: checkpointStore ? (cp) => {
            // Same P1-2 write-disable guard as the v1 sink below.
            if (this.writesDisabled) return;
            job.checkpoint = { phase: cp.phase, updated_at: cp.updated_at };
            const kept = checkpointStore.load().filter((c) => c.job_id !== job.id);
            checkpointStore.save([...kept, cp]);
          } : undefined,
        });
        throwIfAborted(signal);
        clearTimeout(budgetTimer);
        // R-20：保存原生 v2 结果（带 protocol_version 判别），不丢共识等级/哈希/确认/审计
        job.resultV2 = v2;
        job.protocol = 'v2';
        job.finishedAt = new Date().toISOString();
        job.status = v2.status === 'completed' ? 'completed'
          : v2.status === 'blocked' ? 'blocked' : 'partial'; // job 层 rollup；原生状态在 v2_result
        push(`finished: ${job.status} (protocol v2, status=${v2.status}, consensus_level=${v2.consensus_level ?? 'none'})`);
        return;
      }

      config.deliberation = {
        ...config.deliberation,
        max_rounds: EFFORT_ROUNDS[args.effort ?? 'standard'],
      };

      const checkpointStore = this.checkpointStore;
      const result = await deliberate(topic, config, {
        onEvent: push,
        // Shared ledger: rpm/rpd enforced across jobs (R02).
        scheduler,
        signal,
        onEffortDiagnostics,
        pendingHolder,
        // S3 follow-up: see the v2 call above.
        createProvider: gatewayCreateProvider(config, this.gatewaySharedCache),
        // Item 4 slice 1: boundary checkpoints (sync writes; a sink
        // failure fails the run per fail-stop discipline). Volatile
        // mode has no checkpoint store and never checkpoints.
        checkpointJobId: checkpointStore ? job.id : undefined,
        onCheckpoint: checkpointStore ? (cp) => {
          // P1-2: after a timed-out shutdown this manager must never
          // write again (the lock belongs to its successor). Skipping
          // leaves an older, still-valid boundary on disk.
          if (this.writesDisabled) return;
          job.checkpoint = { phase: cp.phase, updated_at: cp.updated_at };
          const kept = checkpointStore.load().filter((c) => c.job_id !== job.id);
          checkpointStore.save([...kept, cp]);
        } : undefined,
      });
      throwIfAborted(signal);
      clearTimeout(budgetTimer);
      job.result = result;
      job.finishedAt = new Date().toISOString();
      // A timed-out job still gets its real result when it lands.
      job.status = result.status === 'completed' ? 'completed'
        : result.status === 'blocked' ? 'blocked' : 'partial';
      push(`finished: ${job.status}`);
    } catch (err) {
      clearTimeout(budgetTimer);
      // Security priority (round-2 item 4): a security failure racing a
      // shutdown must NOT be pause-marked — it is terminal and voids
      // the checkpoint. Pause path: shutdown() already flushed this
      // job's checkpoint. Never mark it failed, never settle it as
      // terminal — the finally below sees a non-terminal status and
      // skips terminal settlement (eviction of other jobs still runs).
      if (err instanceof SecurityFailure) {
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.error = (err as Error).message?.slice(0, 500) ?? 'unknown error';
        job.securityFailed = true;
        push(`security failure: ${job.error} (run permanently unresumable; checkpoint voided)`);
        push(`failed: ${job.error}`);
      } else if (this.pausing && signal.aborted) {
        push('paused for resume');
      } else {
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.error = (err as Error).message?.slice(0, 500) ?? 'unknown error';
        push(`failed: ${job.error}`);
      }
    } finally {
      this.pendingHolders.delete(job.id);
      this.schedulers.delete(job.id);
      this.settleJob(job);
      this.settlePoolKeys.delete(job.id);
    }
  }

  /**
   * Item 4 slice 3: resume a checkpointed job. Occupancy is synchronous,
   * BEFORE the first async op (spec P2): a job with a registered task —
   * including a timed-out job whose background run continues — refuses
   * resume, so the same checkpoint can never run twice. Resume never
   * starts a fresh deliberation: no checkpoint, a terminal job, or a
   * missing checkpoint store are all explicit errors, not fallbacks.
   */
  static validateResumeArgs(raw: unknown): string {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        typeof (raw as Record<string, unknown>).job_id !== 'string' ||
        !(raw as { job_id: string }).job_id.trim()) {
      throw new Error('resume_deliberation: job_id must be a non-empty string');
    }
    return (raw as { job_id: string }).job_id;
  }

  resume(rawArgs: unknown): Job {
    if (this.closing) throw new Error('resume_deliberation: server is shutting down; new jobs are rejected');
    this.health?.assertWritable('resume_deliberation');
    const jobId = JobManager.validateResumeArgs(rawArgs);
    if (this.tasks.has(jobId)) {
      throw new Error(`resume_deliberation: job ${jobId} already has a running task`);
    }
    const existing = this.jobs.get(jobId);
    if (existing) {
      throw new Error(`resume_deliberation: job ${jobId} is already ${existing.status}; only a checkpoint with no live job can resume`);
    }
    if (!this.checkpointStore) {
      throw new Error('resume_deliberation: checkpoints are unavailable in volatile mode');
    }
    const raw = this.checkpointStore.load().find((c) => c.job_id === jobId);
    if (!raw) throw new Error(`resume_deliberation: no checkpoint for job ${jobId}`);
    // Fail-closed: a structurally invalid checkpoint is an explicit
    // error here, never a fresh run.
    const cp = validateCheckpoint(raw);

    const job: Job = {
      id: jobId,
      status: 'running',
      startedAt: new Date().toISOString(),
      progress: [`resumed from checkpoint (${cp.protocol}:${cp.phase})`],
    };
    this.jobs.set(job.id, job);

    const budgetTimer = setTimeout(() => {
      if (job.status === 'running') {
        job.status = 'timeout';
        job.progress.push(`server-side budget exceeded (${DEFAULT_BUDGET_MS}ms); background run continues, poll again for the real result`);
      }
    }, DEFAULT_BUDGET_MS);
    (budgetTimer as unknown as { unref?: () => void }).unref?.();

    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    const task = withAbortSignal(controller.signal, () => withProviderScope(() => this.runResume(job, cp, budgetTimer, controller.signal)));
    this.trackTask(job, task);
    return job;
  }

  /**
   * Item 4 slice 3: the checkpointed view. Only when NO live job exists
   * for the id and the stored checkpoint validates: the job is
   * checkpointed, not unknown. Returns undefined when there is a live
   * job or no checkpoint; throws on a corrupt checkpoint (fail-closed,
   * never served as an empty state). The view is derived, never
   * written back to jobs.json, and never assigned to Job.status.
   */
  checkpointedView(id: string): { job_id: string; status: 'checkpointed'; protocol: 'v1' | 'v2'; phase: string; updated_at: string } | undefined {
    if (this.jobs.has(id)) return undefined;
    if (!this.checkpointStore) return undefined;
    const raw = this.checkpointStore.load().find((c) => c.job_id === id);
    if (!raw) return undefined;
    const cp = validateCheckpoint(raw);
    return { job_id: cp.job_id, status: 'checkpointed', protocol: cp.protocol, phase: cp.phase, updated_at: cp.updated_at };
  }

  /**
   * Shared task bookkeeping for start() and resume(): the outer catch
   * guards provider-scope teardown failures (a teardown throw after
   * run() settled must still persist the outer terminal transition);
   * the finally drops the task/controller so a settled job never
   * blocks a later resume of the same id.
   */
  private trackTask(job: Job, task: Promise<void>): void {
    this.tasks.set(job.id, task);
    void task.catch((err) => {
      // Item 4 slice 3 fix (astra round 1 P1): a pause-marked job must
      // never be overwritten here. A teardown throw after run()
      // pause-marked would otherwise persist a terminal failed record,
      // which blocks resume via existing-job priority even though the
      // pause checkpoint itself survives. (The teardown-failure purpose
      // below is preserved for non-paused jobs: their outer terminal
      // transition still persists.)
      if (job.progress.includes('paused for resume')) return;
      job.status = 'failed';
      job.error = (err as Error).message;
      job.finishedAt = new Date().toISOString();
      if (TERMINAL.has(job.status)) this.persistFinished();
    }).finally(() => { this.tasks.delete(job.id); this.controllers.delete(job.id); });
  }

  private async runResume(job: Job, cp: Checkpoint, budgetTimer: NodeJS.Timeout, signal: AbortSignal): Promise<void> {
    const push = (e: string) => job.progress.push(e);
    const onEffortDiagnostics = (diags: EffortDiagnostic[]) => {
      job.runtime_metadata ??= [...diags];
    };
    // Item 4 slice 3 fix (astra round 1 P1): preparation (config load
    // / validate, pre-engine abort) is NOT a deliberation outcome. A
    // failure here must release the occupancy and keep the checkpoint
    // so the host can retry after fixing the configuration — never
    // settle it as a terminal failed job (which would delete the
    // recovery point and block retry via existing-job priority).
    let engineStarted = false;
    try {
      const config = this.getConfig();
      const { validateConfig } = await import('../config/loader.js');
      throwIfAborted(signal);
      validateConfig(config);
      // S4 fix (astra round 2 P2): the scheduler's fallback table must
      // ALSO come from the frozen roster. The engine's quotaOf already
      // reads frozen quota_group, but the scheduler falls back to this
      // table when the frozen group is undefined — passing the current
      // mapping here would bill a frozen-ungrouped participant to a
      // group the current config added after the checkpoint, while the
      // capture (frozen keys) would miss those observations entirely.
      // Frozen-ungrouped stays ungrouped: only frozen-grouped entries
      // appear in the table.
      const quotaGroups = Object.fromEntries(cp.frozen_roster.participants
        .filter((participant) => participant.quota_group !== undefined)
        .map((participant) => [participant.id, participant.quota_group!]));
      // Caller-supplied scheduler owns its seeding (slice 2): seed from
      // the checkpoint's calls_made so the call budget continues across
      // resume instead of resetting.
      const scheduler = new QuotaScheduler(200, this.ledger, { signal, quotaGroups, initialCallsMade: cp.calls_made });
      this.schedulers.set(job.id, scheduler);
      // S4 fix (astra round 1 P1/P2): freeze the capture key list from
      // the checkpoint frozen roster — the resumed engine attributes
      // calls by frozen quota_group (cfgOf reads frozenById), so the
      // current config's mapping must not leak into the capture. Read
      // directly (no fallback): a roster-less checkpoint fails here as
      // a preparation failure with the checkpoint kept, never as a
      // terminal job with fabricated-empty pools.
      this.settlePoolKeys.set(job.id, poolLedgerKeys(cp.frozen_roster.participants
        .map((p) => ({ id: p.id, quota_group: p.quota_group }))));

      const checkpointStore = this.checkpointStore;
      const onCheckpoint = checkpointStore ? (ncp: Checkpoint) => {
        if (this.writesDisabled) return;
        job.checkpoint = { phase: ncp.phase, updated_at: ncp.updated_at };
        const kept = checkpointStore.load().filter((c) => c.job_id !== job.id);
        checkpointStore.save([...kept, ncp]);
      } : undefined;

      // Item 4 slice 3: hoisted holder (same discipline as run()): the
      // resumed run's in-flight pending is pausable the same way.
      const pendingHolder: { current: PendingStage | undefined } = { current: undefined };
      this.pendingHolders.set(job.id, pendingHolder);
      if (cp.protocol === 'v2') {
        const { deliberateV2 } = await import('../consensus/protocol.js');
        // S3 round-1 P1: build the gateway context BEFORE engineStarted.
        // A construction failure (e.g. an unusable auth dir) is a
        // preparation failure — the checkpoint must be kept, not
        // consumed as an engine failure.
        const createProvider = gatewayCreateProvider(config, this.gatewaySharedCache);
        engineStarted = true;
        const v2 = await deliberateV2(cp.topic, config, {
          onEvent: push,
          scheduler,
          onEffortDiagnostics,
          resumeFrom: cp,
          checkpointJobId: job.id,
          onCheckpoint,
          pendingHolder,
          // S3 follow-up: a resumed gateway job resolves through the
          // same host-side context (built from the CURRENT config, so
          // the frozen-binding checks still compare against it).
          createProvider,
        });
        throwIfAborted(signal);
        clearTimeout(budgetTimer);
        job.resultV2 = v2;
        job.protocol = 'v2';
        job.finishedAt = new Date().toISOString();
        job.status = v2.status === 'completed' ? 'completed'
          : v2.status === 'blocked' ? 'blocked' : 'partial';
        push(`finished: ${job.status} (protocol v2, status=${v2.status}, consensus_level=${v2.consensus_level ?? 'none'})`);
        return;
      }

      // v1 resume: frozen max_rounds from the checkpoint governs; the
      // current config's deliberation.max_rounds is NOT overridden.
      // S3 round-1 P1: build the gateway context BEFORE engineStarted
      // (see the v2 resume branch above).
      const createProvider = gatewayCreateProvider(config, this.gatewaySharedCache);
      engineStarted = true;
      const result = await deliberate(cp.topic, config, {
        onEvent: push,
        scheduler,
        signal,
        onEffortDiagnostics,
        resumeFrom: cp,
        checkpointJobId: job.id,
        onCheckpoint,
        pendingHolder,
        // S3 follow-up: see the v2 resume call above.
        createProvider,
      });
      throwIfAborted(signal);
      clearTimeout(budgetTimer);
      job.result = result;
      job.finishedAt = new Date().toISOString();
      job.status = result.status === 'completed' ? 'completed'
        : result.status === 'blocked' ? 'blocked' : 'partial';
      push(`finished: ${job.status}`);
    } catch (err) {
      clearTimeout(budgetTimer);
      if (!engineStarted) {
        // Preparation failure: release the occupancy, keep the
        // checkpoint, do NOT settle. The job record is deleted (resume
        // refuses any live record, and the checkpointed view only
        // serves ids with no job), so the host sees checkpointed again
        // and can retry; the error goes to stderr for the operator.
        // The finally below still runs settleJob, but the job is gone
        // from the map and non-terminal, so nothing is persisted and
        // the checkpoint is untouched.
        this.jobs.delete(job.id);
        console.error(`resume_deliberation: preparation failed for job ${job.id}, checkpoint kept: ${(err as Error).message}`);
        return;
      }
      // Resume refusal (round-2 item 2): same contract as a preparation
      // failure — the checkpoint is NOT consumed. The job record is
      // deleted so the host sees checkpointed again and can retry after
      // fixing the cause (restoring docs, re-attesting evidence). This
      // branch must precede the pause branch: a refusal is not a pause.
      if (err instanceof ResumeRefusedError) {
        this.jobs.delete(job.id);
        console.error(`resume_deliberation: resume refused for job ${job.id}, checkpoint kept: ${(err as Error).message}`);
        return;
      }
      // Security priority (round-2 item 4): a security failure racing a
      // shutdown must NOT be pause-marked — it is terminal and voids
      // the checkpoint. Pause path (same contract as run()'s catch):
      // shutdown() already flushed this job's checkpoint; never mark
      // it failed.
      if (err instanceof SecurityFailure) {
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.error = (err as Error).message?.slice(0, 500) ?? 'unknown error';
        job.securityFailed = true;
        push(`security failure: ${job.error} (run permanently unresumable; checkpoint voided)`);
        push(`failed: ${job.error}`);
      } else if (this.pausing && signal.aborted) {
        push('paused for resume');
      } else {
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.error = (err as Error).message?.slice(0, 500) ?? 'unknown error';
        push(`failed: ${job.error}`);
      }
    } finally {
      this.pendingHolders.delete(job.id);
      this.schedulers.delete(job.id);
      this.settleJob(job);
      this.settlePoolKeys.delete(job.id);
    }
  }
}

function buildTopic(args: DeliberateArgs): string {
  const parts = [args.question.trim()];
  if (args.context?.trim()) parts.push(`\nBackground context:\n${args.context.trim()}`);
  if (args.constraints?.length) {
    parts.push(`\nHard constraints (the decision MUST respect these):\n${args.constraints.map((c) => `- ${c}`).join('\n')}`);
  }
  if (args.candidates?.length) {
    parts.push(
      `\nCandidate options under consideration:\n${args.candidates.map((c) => `- ${c.label}${c.description ? `: ${c.description}` : ''}`).join('\n')}`
    );
  }
  return parts.join('\n');
}

/** Fixed return shape — hosts parse this, not our internals. */
export function jobToResult(job: Job, persistence?: 'volatile' | 'failed'): Record<string, unknown> {
  const base = {
    job_id: job.id,
    status: job.status,
    progress: job.progress,
    started_at: job.startedAt,
    finished_at: job.finishedAt ?? null,
    // Runtime spec §5: the effort snapshot is exposed on the OUTER
    // layer only — protocol payloads below stay byte-identical.
    // null = not recorded (still preparing, failed before
    // preparation, or a pre-existing record); never fabricated.
    runtime_metadata: job.runtime_metadata ?? null,
    // S4 MCP projection: settlement-captured pool observations (see
    // the Job field). null = not recorded (job still running, or a
    // pre-existing record); a settled job with nothing observed
    // projects {} — captured-but-empty, distinct from null.
    quota_pools: job.quota_pools ?? null,
    ...(persistence ? { persistence } : {}),
  };
  if (job.error) return { ...base, error: job.error };
  // R-20：v2 返回原生 result-v2（带 protocol_version 判别）；v1 形状保持原样
  if (job.resultV2) {
    const v2 = job.resultV2;
    return {
      ...base,
      protocol: 'v2' as const,
      protocol_version: v2.protocol_version,
      status_v2: v2.status,
      consensus_level: v2.consensus_level,
      // 缺口字段顶层透传（与 v1 同名），host 不必钻进 v2_result 才看得到；
      // 完整原生结果仍在 v2_result 内。
      information_gaps: v2.informationGaps,
      gaps_block_conclusion: v2.gapsBlockConclusion,
      v2_result: v2,
    };
  }
  const r = job.result;
  if (!r) return base;
  return {
    ...base,
    protocol: 'v1' as const,
    topic: r.topic,
    conclusion: r.decision.conclusion || null,
    confidence: r.decision.confidence,
    dissent: r.decision.dissent,
    action_items: r.actionItems,
    participants: r.participants,
    stages: r.stages,
    calls_made: r.callsMade,
    parse_errors: r.parseErrors,
    verification_status: r.verification.status,
    // S1 receipt ledger: per-attempt requested/reported models, mismatch
    // flags, usage + provenance labels (unknown never rendered as zero).
    receipts: collectV1Receipts(r),
    // 缺口字段（切片 1 加入 DeliberationResult 后，此处曾漏透传；
    // MCP 默认走 v1，漏了它 host 就无法闭环）。
    information_gaps: r.informationGaps,
    gaps_block_conclusion: r.gapsBlockConclusion,
  };
}

export const DELIBERATE_TOOL = {
  name: 'deliberate',
  description:
    'Start a multi-model deliberation on a question. Multiple configured AI models debate ' +
    '(blind first round, then cross-examination), a designated decider rules, and you get back ' +
    'a structured conclusion with approved action items. Returns a job_id immediately — poll ' +
    'deliberation_status for the result. Prefer this over asking a single model when the ' +
    'question benefits from independent scrutiny (design decisions, trade-offs, picking ' +
    'between candidate options).',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question or decision to deliberate. Required.' },
      context: { type: 'string', description: 'Background context the deliberators should know.' },
      constraints: {
        type: 'array',
        items: { type: 'string' },
        description: 'Hard constraints the decision must respect.',
      },
      candidates: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['label'],
        },
        description: 'Candidate options to choose between (for decision-type questions).',
      },
      effort: {
        type: 'string',
        enum: ['quick', 'standard', 'deep'],
        description: 'quick = 1 debate round, standard = 2, deep = 3. Default: standard.',
      },
      max_duration_ms: {
        type: 'number',
        description: 'Server-side time budget for the deliberation (default 15 min, max 1h). ' +
          'This is NOT the MCP transport timeout — if the budget expires, the job is marked ' +
          'timeout but keeps running; poll again for the real result.',
      },
      protocol: {
        type: 'string',
        enum: ['v1', 'v2'],
        description: 'Deliberation protocol: v1 (default, debate + decider) or v2 ' +
          '(consensus protocol: blind proposals, anonymous voting, dedup, refinement, ' +
          'convergence, final confirmation). Default: v1.',
      },
    },
    required: ['question'],
  },
};

export const DELIBERATION_STATUS_TOOL = {
  name: 'deliberation_status',
  description: 'Poll a deliberation job started by deliberate. Returns the fixed-shape result ' +
    'when finished (status completed/partial/blocked), or the current progress while running.',
  inputSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'The job_id returned by deliberate. Required.' },
    },
    required: ['job_id'],
  },
};

export const RESUME_DELIBERATION_TOOL = {
  name: 'resume_deliberation',
  description: 'Resume a checkpointed deliberation after a crash or a paused shutdown. ' +
    'The job must have a valid checkpoint on disk and no live job record — a terminal job, ' +
    'a running job, or a missing checkpoint are explicit errors, never a fresh deliberation. ' +
    'On success the job returns to running; poll deliberation_status for the result.',
  inputSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'The job_id of the checkpointed job. Required.' },
    },
    required: ['job_id'],
  },
};
