/** Shared account quotas, with a per-deliberation budget for actual attempts. */
import { abortable, currentSignal, delay, throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import { retryAfterMs, withRetry, type RetryOptions } from '../utils/retry.js';
import type { PersistenceHealth } from '../persistence/health.js';
import { SCHEMA_VERSION, type QuotaSnapshot } from '../persistence/stores.js';
import { coercePoolObservation, poolStateRejection } from '../config/pool-state.js';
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

export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

/** Parse an observed-at timestamp; missing/unparseable counts as oldest. */
function toMs(value: string | undefined): number {
  if (value === undefined) return -Infinity;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? -Infinity : ms;
}

export class QuotaLedger {
  private lastCallAt = new Map<string, number>();
  private dayCount = new Map<string, { day: string; count: number }>();
  private queues = new Map<string, Promise<void>>();
  private cooldownUntil = new Map<string, number>();
  private limits = new Map<string, QuotaConfig>();
  /** Subscription-pool state learned per ledger key (S4). */
  private pools = new Map<string, PoolObservation>();
  private writesDisabled = false;
  private readonly persistence?: QuotaPersistence;
  private readonly health?: PersistenceHealth;
  private readonly nowFn?: () => Date;

  constructor(opts: QuotaLedgerOptions = {}) {
    this.persistence = opts.persistence;
    this.health = opts.health;
    this.nowFn = opts.now;
    if (this.persistence) {
      // Restore durable state: today's counts, all learned limits, and
      // pacing/cooldown timestamps (restart must not reset throttling).
      const snap = this.persistence.load();
      if (snap) {
        const today = this.today();
        for (const [key, entry] of Object.entries(snap.day_counts)) {
          if (entry.day === today) this.dayCount.set(key, { ...entry });
        }
        for (const [key, limit] of Object.entries(snap.limits)) this.limits.set(key, { ...limit });
        for (const [key, pool] of Object.entries(snap.pools ?? {})) this.pools.set(key, coercePoolObservation(pool));
        for (const [key, at] of Object.entries(snap.last_call_at)) this.lastCallAt.set(key, at);
        for (const [key, at] of Object.entries(snap.cooldown_until)) this.cooldownUntil.set(key, at);
      }
    }
  }

  private now(): Date {
    return this.nowFn ? this.nowFn() : new Date();
  }

  private nowMs(): number {
    return this.now().getTime();
  }

  private today(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private snapshot(): QuotaSnapshot {
    return {
      schema_version: SCHEMA_VERSION,
      day_counts: Object.fromEntries([...this.dayCount.entries()].map(([k, v]) => [k, { ...v }])),
      limits: Object.fromEntries([...this.limits.entries()].map(([k, v]) => [k, { ...v }])),
      pools: Object.fromEntries([...this.pools.entries()].map(([k, v]) => [k, { ...v }])),
      last_call_at: Object.fromEntries(this.lastCallAt.entries()),
      cooldown_until: Object.fromEntries(this.cooldownUntil.entries()),
    };
  }

  /** Synchronous durable write; failures propagate (the store marks health failed). */
  private persist(): void {
    if (this.writesDisabled) return;
    this.persistence?.save(this.snapshot());
  }

  /**
   * P1-2: permanently stop writing. Called by the owning JobManager
   * when shutdown() times out — late-settling tasks must not write
   * quota state after the lock moved to a successor. In-memory
   * accounting continues; only the disk write is suppressed.
   */
  disableWrites(): void {
    this.writesDisabled = true;
  }

  /** Current pool observation for a ledger key, if any (copy; S4 output reads this). */
  poolObservation(key: string): PoolObservation | undefined {
    const pool = this.pools.get(key);
    return pool === undefined ? undefined : { ...pool };
  }

  cooldown(key: string, ms: number): void {
    this.cooldownUntil.set(key, Math.max(this.cooldownUntil.get(key) ?? 0, this.nowMs() + ms));
    if (this.persistence) {
      try {
        this.persist();
      } catch (err) {
        // cooldown runs on an error path — never mask the original
        // failure by throwing here. Marking health failed halts later
        // acquires, which is the conservative direction.
        this.health?.fail('quota cooldown', err);
      }
    }
  }

  async acquire(key: string, quota: QuotaConfig | undefined, signal = currentSignal(), dispatch?: () => void): Promise<void> {
    throwIfAborted(signal);
    this.health?.assertWritable('quota acquire');
    // Every pool field acquire accepts is validated before any state
    // changes, with the loader's rules: an invalid value must fail the
    // acquire, never lodge an unpersistable entry in the pool map
    // (round-1 P2-2, round-2 P2). Restore relies on the store's own
    // validation (FileQuotaStore.load validates; FileQuotaStore.save does
    // not re-validate, so acquire is the production write boundary).
    if (quota !== undefined) {
      if (quota.billing_type !== undefined && quota.billing_type !== 'api' && quota.billing_type !== 'subscription') {
        throw new Error(`quota.billing_type must be 'api' or 'subscription', got ${String(quota.billing_type)}`);
      }
      // Same rule as the loader (UAA-L08). acquire is the production
      // write into the ledger that MCP later projects, so a bypassed
      // config must not lodge `verified` here either.
      if (quota.pool_state !== undefined && quota.pool_state !== 'declared' && quota.pool_state !== 'unknown') {
        throw new Error(poolStateRejection(quota.pool_state));
      }
      for (const k of ['window', 'remaining_unit'] as const) {
        if (quota[k] !== undefined && (typeof quota[k] !== 'string' || !(quota[k] as string).trim())) {
          throw new Error(`quota.${k} must be a non-empty string`);
        }
      }
      if (quota.reset_at !== undefined && (typeof quota.reset_at !== 'string' || Number.isNaN(Date.parse(quota.reset_at)))) {
        throw new Error(`quota.reset_at must be an ISO 8601 date string, got ${String(quota.reset_at)}`);
      }
      if (quota.max_concurrency !== undefined && (!Number.isInteger(quota.max_concurrency) || quota.max_concurrency <= 0)) {
        throw new Error(`quota.max_concurrency must be a positive integer, got ${String(quota.max_concurrency)}`);
      }
      if (quota.remaining !== undefined) {
        if (typeof quota.remaining !== 'number' || !Number.isFinite(quota.remaining) || quota.remaining < 0) {
          throw new Error(`quota.remaining must be a finite number >= 0, got ${String(quota.remaining)}`);
        }
        if (quota.remaining_source !== undefined && quota.remaining_source !== 'manual' && quota.remaining_source !== 'gateway' && quota.remaining_source !== 'upstream' && quota.remaining_source !== 'unknown') {
          throw new Error(`quota.remaining_source must be 'manual', 'gateway', 'upstream' or 'unknown', got ${String(quota.remaining_source)}`);
        }
        if (quota.remaining_observed_at !== undefined && (typeof quota.remaining_observed_at !== 'string' || Number.isNaN(Date.parse(quota.remaining_observed_at)))) {
          throw new Error(`quota.remaining_observed_at must be an ISO 8601 date string, got ${String(quota.remaining_observed_at)}`);
        }
      }
    }
    // An alias with looser/missing hints cannot erase a known account limit.
    const known = this.limits.get(key);
    const min = (a?: number, b?: number) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
    const merged: QuotaConfig = { rpm: min(known?.rpm, quota?.rpm), rpd: min(known?.rpd, quota?.rpd) };
    this.limits.set(key, merged);
    const limitsTightened = merged.rpm !== known?.rpm || merged.rpd !== known?.rpd;
    // Subscription-pool state (S4): descriptive fields track the latest
    // config declaration — a present field overwrites the stored value, so
    // a new config's reset or pool_state supersedes a stale persisted fact
    // (round-1 P1-1). Absent fields never clobber: a quota-less alias must
    // not erase another participant's declaration. Within one config the
    // loader requires same-group participants to agree, so in-run
    // conflicts cannot arise from loader-validated configs; direct
    // acquire calls resolve last-writer-wins per call order. Retained
    // fields are last-known values from previous runs: a displayed
    // description may combine the current run's declarations with
    // retained values that predate the current config (round-2 P2).
    // The remaining observation is newest-wins by observed time
    // regardless of source (a newer manual observation overwrites an
    // older upstream one — that is the rule, stated plainly, not a
    // convergence guarantee); untimestamped counts as oldest, so an
    // untimestamped config seed never overwrites a timestamped
    // observation.
    const knownPool = this.pools.get(key);
    const mergedPool: PoolObservation = { ...knownPool };
    let poolChanged = false;
    for (const k of ['billing_type', 'pool_state', 'window', 'reset_at', 'max_concurrency'] as const) {
      if (quota?.[k] !== undefined && mergedPool[k] !== quota[k]) {
        (mergedPool as Record<string, unknown>)[k] = quota[k];
        poolChanged = true;
      }
    }
    if (quota?.remaining !== undefined) {
      const storedMs = toMs(mergedPool.remaining_observed_at);
      const incomingMs = toMs(quota.remaining_observed_at);
      if (mergedPool.remaining === undefined || incomingMs > storedMs) {
        mergedPool.remaining = quota.remaining;
        mergedPool.remaining_unit = quota.remaining_unit;
        mergedPool.remaining_source = quota.remaining_source;
        mergedPool.remaining_observed_at = quota.remaining_observed_at;
        poolChanged = true;
      }
    }
    if (Object.keys(mergedPool).length > 0) this.pools.set(key, mergedPool);
    if (this.persistence && (limitsTightened || poolChanged)) {
      // A tightened limit or a learned pool fact is an account fact:
      // persist it the moment it is learned, before any dispatch. If
      // this write fails the acquire fails — a looser alias must never
      // get in first after a restart and spend against a limit we
      // already knew.
      this.persist();
    }
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => next);
    this.queues.set(key, tail);
    try {
      await abortable(previous, signal);
      while (true) {
        throwIfAborted(signal);
        const limits = this.limits.get(key)!;
        const day = this.today();
        const entry = this.dayCount.get(key);
        const count = entry?.day === day ? entry.count : 0;
        if (limits.rpd !== undefined && count >= limits.rpd) {
          throw new QuotaExceededError(`Daily quota exhausted for "${key}" (rpd=${limits.rpd})`);
        }
        const last = this.lastCallAt.get(key);
        const pacedAt = limits.rpm && last !== undefined ? last + 60000 / limits.rpm : 0;
        const wait = Math.max(pacedAt, this.cooldownUntil.get(key) ?? 0) - this.nowMs();
        if (wait > 0) {
          await delay(wait, signal);
          continue;
        }
        // Charge first, dispatch second: the count must be durable
        // before the call is allowed (a crash must not un-charge it).
        const prevEntry = this.dayCount.get(key);
        const prevLast = this.lastCallAt.get(key);
        this.dayCount.set(key, { day, count: count + 1 });
        this.lastCallAt.set(key, this.nowMs());
        try {
          this.persist();
        } catch (err) {
          // Unrecorded calls never dispatch: roll the charge back.
          if (prevEntry) this.dayCount.set(key, prevEntry); else this.dayCount.delete(key);
          if (prevLast === undefined) this.lastCallAt.delete(key); else this.lastCallAt.set(key, prevLast);
          throw err;
        }
        // Even synchronous I/O can cross midnight: re-check the date
        // after persisting and move the charge to the dispatch day —
        // yesterday's allowance must never buy today's call. A failure
        // of this second write leaves the (conservative) charge in
        // memory and health failed; dispatch still does not happen.
        const afterDay = this.today();
        if (afterDay !== day) {
          this.dayCount.set(key, { day: afterDay, count: 1 });
          this.lastCallAt.set(key, this.nowMs());
          this.persist();
        }
        dispatch?.();
        return;
      }
    } finally {
      release();
      // A cancelled waiter still preserves the dependency on previous.
      void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    }
  }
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

export class QuotaScheduler {
  private totalCalls = 0;
  private reservations = 0;

  constructor(
    private readonly maxTotalCalls: number = 200,
    private readonly ledger: QuotaLedger = new QuotaLedger(),
    private readonly options: SchedulerOptions = {}
  ) {
    const seed = options.initialCallsMade;
    if (seed !== undefined) {
      if (!Number.isInteger(seed) || seed < 0 || seed > maxTotalCalls) {
        throw new Error(`QuotaScheduler: initialCallsMade must be an integer within [0, ${maxTotalCalls}]`);
      }
      this.totalCalls = seed;
    }
  }

  async schedule<T>(participant: string, quota: QuotaConfig | undefined, fn: () => Promise<T>, signal = currentSignal(this.options.signal)): Promise<T> {
    const groups = this.options.quotaGroups;
    const group = quota?.group ?? (groups && Object.prototype.hasOwnProperty.call(groups, participant) ? groups[participant] : undefined);
    const key = group === undefined ? `participant:${participant}` : `group:${group}`;
    return withRetry(async () => {
      throwIfAborted(signal);
      // Atomic reservation before the first await; queued calls occupy budget.
      if (this.totalCalls + this.reservations >= this.maxTotalCalls) {
        throw new QuotaExceededError(`Deliberation call budget exhausted (${this.maxTotalCalls} calls)`);
      }
      this.reservations++;
      let dispatched = false;
      let attempt!: Promise<T>;
      try {
        try {
          await this.ledger.acquire(key, quota, signal, () => {
            this.reservations--;
            dispatched = true;
            this.totalCalls++;
            // No await between the quota charge and starting the attempt.
            attempt = withAbortSignal(signal, fn);
          });
        } finally {
          if (!dispatched) this.reservations--;
        }
        return await attempt;
      } catch (error) {
        const cooldown = retryAfterMs(error);
        if (cooldown > 0) this.ledger.cooldown(key, cooldown);
        throw error;
      }
    }, { ...this.options, signal });
  }

  get callsMade(): number { return this.totalCalls; }
}
