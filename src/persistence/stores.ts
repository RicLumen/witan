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
import { coercePoolObservation, coerceQuotaPools, isReadableStoredPoolState } from '../config/pool-state.js';
import type { PoolObservation } from '../config/types.js';
import { readFileIfExists, writeFileAtomicSync } from './durable-fs.js';
import { validateCheckpoint, type Checkpoint } from '../deliberation/checkpoint.js';

export const SCHEMA_VERSION = 1;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseVersioned(text: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${label}: corrupt state file (invalid JSON: ${(err as Error).message}); refusing to start from empty state`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label}: corrupt state file (top level is not an object); refusing to start from empty state`);
  }
  const v = parsed.schema_version;
  if (v !== SCHEMA_VERSION) {
    throw new Error(
      `${label}: unsupported schema_version ${JSON.stringify(v)} (this build supports ${SCHEMA_VERSION}); refusing to modify the file`
    );
  }
  return parsed;
}

// ---------------------------------------------------------------- jobs

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'partial', 'blocked', 'failed', 'timeout']);

export class FileJobStore {
  constructor(
    private readonly path: string,
    private readonly health?: PersistenceHealth
  ) {}

  /** Load persisted terminal jobs in file (insertion) order. Throws on corruption/version. */
  load(): Job[] {
    const text = readFileIfExists(this.path);
    if (text === undefined) return [];
    const parsed = parseVersioned(text, 'jobs.json');
    if (!Array.isArray(parsed.jobs)) {
      throw new Error('jobs.json: corrupt state file ("jobs" is not an array); refusing to start from empty state');
    }
    const jobs: Job[] = [];
    for (const [i, raw] of parsed.jobs.entries()) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string' || typeof raw.status !== 'string' ||
          !TERMINAL_STATUSES.has(raw.status) || typeof raw.startedAt !== 'string' ||
          !Array.isArray(raw.progress)) {
        throw new Error(`jobs.json: corrupt state file (jobs[${i}] is not a terminal job record); refusing to start from empty state`);
      }
      // UAA-L08: a historical quota_pools.pool_state of `verified` is not
      // evidence. Read it back as `declared` so the in-memory job and the
      // next save do not keep the word.
      if (isPlainObject(raw.quota_pools)) {
        raw.quota_pools = coerceQuotaPools(raw.quota_pools as Record<string, PoolObservation>);
      }
      jobs.push(raw as unknown as Job);
    }
    return jobs;
  }

  /** Persist the full terminal-job set (array order = insertion order). */
  save(jobs: Job[]): void {
    this.health?.assertWritable('jobs save');
    try {
      writeFileAtomicSync(this.path, JSON.stringify({ schema_version: SCHEMA_VERSION, jobs }));
    } catch (err) {
      throw this.health ? this.health.fail('jobs save', err) : err;
    }
  }
}

// ----------------------------------------------------------- checkpoints

export class FileCheckpointStore {
  constructor(
    private readonly path: string,
    private readonly health?: PersistenceHealth
  ) {}

  /** Load all checkpoints (one per job, latest only) in file order. Throws on corruption/version. */
  load(): Checkpoint[] {
    const text = readFileIfExists(this.path);
    if (text === undefined) return [];
    const parsed = parseVersioned(text, 'checkpoints.json');
    if (!Array.isArray(parsed.checkpoints)) {
      throw new Error('checkpoints.json: corrupt state file ("checkpoints" is not an array); refusing to start from empty state');
    }
    return parsed.checkpoints.map((raw, i) => {
      try {
        return validateCheckpoint(raw);
      } catch (err) {
        throw new Error(`checkpoints.json: corrupt state file (checkpoints[${i}]: ${(err as Error).message}); refusing to start from empty state`);
      }
    });
  }

  /** Persist the full checkpoint set (one entry per job). */
  save(checkpoints: Checkpoint[]): void {
    this.health?.assertWritable('checkpoints save');
    try {
      writeFileAtomicSync(this.path, JSON.stringify({ schema_version: SCHEMA_VERSION, checkpoints }));
    } catch (err) {
      throw this.health ? this.health.fail('checkpoints save', err) : err;
    }
  }

  /** Delete one job's checkpoint (no-op when absent). Persists the trimmed set. */
  delete(jobId: string): void {
    const kept = this.load().filter((c) => c.job_id !== jobId);
    this.save(kept);
  }
}

// ---------------------------------------------------------------- quota

export interface QuotaSnapshot {
  schema_version: typeof SCHEMA_VERSION;
  day_counts: Record<string, { day: string; count: number }>;
  limits: Record<string, { rpm?: number; rpd?: number }>;
  /** Subscription-pool observations per ledger key (S4; absent in old snapshots = none). */
  pools: Record<string, PoolObservation>;
  last_call_at: Record<string, number>;
  cooldown_until: Record<string, number>;
}

function isCountEntry(v: unknown): v is { day: string; count: number } {
  return isPlainObject(v) && typeof v.day === 'string' && typeof v.count === 'number';
}

function isLimitEntry(v: unknown): v is { rpm?: number; rpd?: number } {
  return isPlainObject(v) &&
    (v.rpm === undefined || typeof v.rpm === 'number') &&
    (v.rpd === undefined || typeof v.rpd === 'number');
}

function isPoolEntry(v: unknown): v is PoolObservation {
  if (!isPlainObject(v)) return false;
  const allowed = ['billing_type', 'pool_state', 'window', 'reset_at', 'remaining', 'remaining_unit', 'remaining_source', 'remaining_observed_at', 'max_concurrency'];
  if (Object.keys(v).some((k) => !allowed.includes(k))) return false;
  if (v.billing_type !== undefined && v.billing_type !== 'api' && v.billing_type !== 'subscription') return false;
  // Legacy `verified` is readable (then coerced to `declared` by load).
  // It is not a loadable config value (UAA-L08).
  if (!isReadableStoredPoolState(v.pool_state)) return false;
  if (v.window !== undefined && (typeof v.window !== 'string' || !v.window.trim())) return false;
  if (v.reset_at !== undefined && (typeof v.reset_at !== 'string' || Number.isNaN(Date.parse(v.reset_at)))) return false;
  if (v.remaining !== undefined && (typeof v.remaining !== 'number' || !Number.isFinite(v.remaining) || (v.remaining as number) < 0)) return false;
  if (v.remaining_unit !== undefined && (typeof v.remaining_unit !== 'string' || !v.remaining_unit.trim())) return false;
  if (v.remaining_source !== undefined && v.remaining_source !== 'manual' && v.remaining_source !== 'gateway' && v.remaining_source !== 'upstream' && v.remaining_source !== 'unknown') return false;
  if (v.remaining_observed_at !== undefined && (typeof v.remaining_observed_at !== 'string' || Number.isNaN(Date.parse(v.remaining_observed_at)))) return false;
  if (v.max_concurrency !== undefined && (typeof v.max_concurrency !== 'number' || !Number.isInteger(v.max_concurrency) || (v.max_concurrency as number) <= 0)) return false;
  return true;
}

function isNumberRecord(v: unknown): v is Record<string, number> {
  return isPlainObject(v) && Object.values(v).every((x) => typeof x === 'number');
}

export class FileQuotaStore {
  constructor(
    private readonly path: string,
    private readonly health?: PersistenceHealth
  ) {}

  load(): QuotaSnapshot | undefined {
    const text = readFileIfExists(this.path);
    if (text === undefined) return undefined;
    const parsed = parseVersioned(text, 'quota.json');
    // Old snapshots predate pools: absent means no observations, not corruption.
    // Migration is forward-only: an older binary that rewrites this file drops
    // pools (it does not know the field). Do not downgrade after upgrading.
    const pools = parsed.pools === undefined ? {} : parsed.pools;
    const snap: QuotaSnapshot = {
      schema_version: SCHEMA_VERSION,
      day_counts: parsed.day_counts as QuotaSnapshot['day_counts'],
      limits: parsed.limits as QuotaSnapshot['limits'],
      pools: pools as QuotaSnapshot['pools'],
      last_call_at: parsed.last_call_at as QuotaSnapshot['last_call_at'],
      cooldown_until: parsed.cooldown_until as QuotaSnapshot['cooldown_until'],
    };
    if (!isPlainObject(parsed.day_counts) || !Object.values(parsed.day_counts).every(isCountEntry) ||
        !isPlainObject(parsed.limits) || !Object.values(parsed.limits).every(isLimitEntry) ||
        !isPlainObject(pools) || !Object.values(pools).every(isPoolEntry) ||
        !isNumberRecord(parsed.last_call_at) || !isNumberRecord(parsed.cooldown_until)) {
      throw new Error('quota.json: corrupt state file (snapshot fields have unexpected shapes); refusing to start from empty state');
    }
    // UAA-L08: historical `verified` never had evidence. Read it as
    // `declared` so the restored ledger cannot project the old word.
    for (const [key, pool] of Object.entries(pools as Record<string, PoolObservation>)) {
      (pools as Record<string, PoolObservation>)[key] = coercePoolObservation(pool);
    }
    return snap;
  }

  save(snapshot: QuotaSnapshot): void {
    this.health?.assertWritable('quota save');
    try {
      writeFileAtomicSync(this.path, JSON.stringify(snapshot));
    } catch (err) {
      throw this.health ? this.health.fail('quota save', err) : err;
    }
  }
}
