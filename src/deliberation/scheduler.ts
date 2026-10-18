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

export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

export class QuotaScheduler {
  private lastCallAt = new Map<string, number>();
  private dayCount = new Map<string, { day: string; count: number }>();
  private totalCalls = 0;

  constructor(private readonly maxTotalCalls: number = 200) {}

  private today(): string {
    return new Date().toISOString().slice(0, 10);
  }

  async schedule<T>(key: string, quota: QuotaConfig | undefined, fn: () => Promise<T>): Promise<T> {
    if (this.totalCalls >= this.maxTotalCalls) {
      throw new QuotaExceededError(
        `Deliberation call budget exhausted (${this.maxTotalCalls} calls). Aborting rather than spending blindly.`
      );
    }

    // Daily budget: refuse, don't burn retries.
    if (quota?.rpd) {
      const entry = this.dayCount.get(key);
      const today = this.today();
      const count = entry && entry.day === today ? entry.count : 0;
      if (count >= quota.rpd) {
        throw new QuotaExceededError(`Daily quota exhausted for "${key}" (rpd=${quota.rpd})`);
      }
    }

    // Per-minute pacing.
    if (quota?.rpm && quota.rpm > 0) {
      const minInterval = 60000 / quota.rpm;
      const last = this.lastCallAt.get(key) ?? 0;
      const wait = minInterval - (Date.now() - last);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }

    this.lastCallAt.set(key, Date.now());
    this.totalCalls++;
    if (quota?.rpd) {
      const today = this.today();
      const entry = this.dayCount.get(key);
      this.dayCount.set(key, { day: today, count: (entry && entry.day === today ? entry.count : 0) + 1 });
    }
    return fn();
  }

  get callsMade(): number {
    return this.totalCalls;
  }
}
