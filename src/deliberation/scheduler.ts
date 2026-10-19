/** Shared account quotas, with a per-deliberation budget for actual attempts. */
import { abortable, currentSignal, delay, throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import { retryAfterMs, withRetry, type RetryOptions } from '../utils/retry.js';

export interface QuotaConfig {
  rpm?: number;
  rpd?: number;
  /** Explicit shared account group, independent of participant IDs. */
  group?: string;
}

export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

export class QuotaLedger {
  private lastCallAt = new Map<string, number>();
  private dayCount = new Map<string, { day: string; count: number }>();
  private queues = new Map<string, Promise<void>>();
  private cooldownUntil = new Map<string, number>();
  private limits = new Map<string, QuotaConfig>();

  cooldown(key: string, ms: number): void {
    this.cooldownUntil.set(key, Math.max(this.cooldownUntil.get(key) ?? 0, Date.now() + ms));
  }

  async acquire(key: string, quota: QuotaConfig | undefined, signal = currentSignal(), dispatch?: () => void): Promise<void> {
    throwIfAborted(signal);
    // An alias with looser/missing hints cannot erase a known account limit.
    const known = this.limits.get(key);
    const min = (a?: number, b?: number) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
    this.limits.set(key, { rpm: min(known?.rpm, quota?.rpm), rpd: min(known?.rpd, quota?.rpd) });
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
        const day = new Date().toISOString().slice(0, 10);
        const entry = this.dayCount.get(key);
        const count = entry?.day === day ? entry.count : 0;
        if (limits.rpd !== undefined && count >= limits.rpd) {
          throw new QuotaExceededError(`Daily quota exhausted for "${key}" (rpd=${limits.rpd})`);
        }
        const last = this.lastCallAt.get(key);
        const pacedAt = limits.rpm && last !== undefined ? last + 60000 / limits.rpm : 0;
        const wait = Math.max(pacedAt, this.cooldownUntil.get(key) ?? 0) - Date.now();
        if (wait > 0) {
          await delay(wait, signal);
          continue;
        }
        this.dayCount.set(key, { day, count: count + 1 });
        this.lastCallAt.set(key, Date.now());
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
}

export class QuotaScheduler {
  private totalCalls = 0;
  private reservations = 0;

  constructor(
    private readonly maxTotalCalls: number = 200,
    private readonly ledger: QuotaLedger = new QuotaLedger(),
    private readonly options: SchedulerOptions = {}
  ) {}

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
