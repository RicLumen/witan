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
import type { WitanConfig } from '../config/types.js';
import type { ConsensusResultV2 } from '../consensus/types.js';
import { deliberate, type DeliberationResult } from '../deliberation/protocol.js';
import { QuotaLedger, QuotaScheduler } from '../deliberation/scheduler.js';
import { throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import { withProviderScope } from '../providers/factory.js';
import { killAllCliChildren } from '../providers/cli/base.js';
import type { PersistenceHealth } from '../persistence/health.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import type { Checkpoint } from '../deliberation/checkpoint.js';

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
   * reasoning_effort diagnostics snapshot (runtime spec §5): one
   * frozen record per participant, captured at run preparation and
   * readable while the job is active; persisted with the job at
   * terminal state under the existing terminal-only contract (never
   * written for active jobs). Absent = not recorded (the run failed
   * before preparation, or the record predates this field) — it is
   * never back-filled or fabricated.
   */
  runtime_metadata?: EffortDiagnostic[];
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
   * never overwrite the lock successor's snapshot. Resolves (never
   * rejects on timeout) once no further disk write is possible.
   */
  shutdown(timeoutMs = 5000): Promise<void> {
    this.closing = true;
    for (const controller of this.controllers.values()) controller.abort(new Error('Server is shutting down'));
    return this.shutdownTask ??= new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.disableWrites();
        resolve();
      }, timeoutMs);
      Promise.all([Promise.allSettled([...this.tasks.values()]), killAllCliChildren()])
        .then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); this.disableWrites(); resolve(); });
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
    this.tasks.set(job.id, task);
    // The task settles inside run(): terminal state, final progress and
    // eviction are persisted in run()'s finally, BEFORE the provider
    // scope tears down — a poll that observes a terminal status must
    // never find the snapshot missing from disk (P1-1).
    void task.catch((err) => {
      job.status = 'failed';
      job.error = (err as Error).message;
      job.finishedAt = new Date().toISOString();
      // New P1 (re-review): the outer layer (e.g. provider-scope
      // cleanup throwing after run() settled) can still flip the
      // terminal state AFTER run()'s settlement persist. Persist the
      // outer transition too — otherwise memory and disk disagree
      // after a restart. persistFinished() honors the shutdown
      // write-disable flag, so the P1-2 guarantee still holds.
      if (TERMINAL.has(job.status)) this.persistFinished();
    }).finally(() => { this.tasks.delete(job.id); this.controllers.delete(job.id); });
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

      const topic = buildTopic(args);
      if (args.protocol === 'v2') {
        const { deliberateV2 } = await import('../consensus/protocol.js');
        // R-24：v2 走与 v1 同一共享配额账本（rpm/rpd 跨 job 统一记账）
        const v2 = await deliberateV2(topic, config, {
          onEvent: push,
          scheduler,
          onEffortDiagnostics,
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
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      job.error = (err as Error).message?.slice(0, 500) ?? 'unknown error';
      push(`failed: ${job.error}`);
    } finally {
      // Item 4 settlement order (P1-4): (1) evict only jobs whose
      // checkpoints are confirmed deleted — a checkpoint must never
      // outlive its job's durable terminal record, or a later eviction
      // could leave a stale checkpoint to resurrect a terminal job;
      // (2) clear this job's checkpoint summary and save the terminal
      // set with confirmation; (3) only then delete this job's
      // checkpoint. A delete failure here is covered by startup
      // reconciliation (the job stays in the durable terminal set).
      // P1-1: settlement + persistence share one boundary, inside the
      // task and before provider-scope teardown. By the time the outer
      // promise settles, the terminal snapshot is already durable.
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
        if (this.persistFinishedConfirmed() && this.checkpointStore) {
          try {
            this.checkpointStore.delete(job.id);
          } catch {
            // Startup reconciliation deletes it (job is terminal on disk).
          }
        }
      }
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
