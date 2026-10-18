/**
 * Quota-aware scheduling.
 *
 * Two layers:
 * - QuotaLedger: SHARED across jobs (per-participant rpm pacing + rpd
 *   counting). Lives as long as the MCP server. Per-key serialized so
 *   concurrent jobs pace correctly (R02).
 * - QuotaScheduler: per-deliberation. Enforces the single-job total call
 *   budget and delegates pacing/counting to the shared ledger.
 *
 * Limitation (documented): two participants sharing one underlying
 * key/endpoint are counted separately.
 */
export class QuotaExceededError extends Error {
    constructor(message) {
        super(message);
        this.name = 'QuotaExceededError';
    }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class QuotaLedger {
    lastCallAt = new Map();
    dayCount = new Map();
    queues = new Map();
    today() {
        return new Date().toISOString().slice(0, 10);
    }
    /**
     * Reserve one call for `key`. Waits for rpm pacing; throws
     * QuotaExceededError (no retry) when the daily budget is exhausted.
     * Per-key serialized so concurrent jobs can't both slip through.
     */
    async acquire(key, quota) {
        const prev = this.queues.get(key) ?? Promise.resolve();
        let release;
        const next = new Promise((r) => { release = r; });
        this.queues.set(key, prev.then(() => next));
        await prev;
        try {
            if (quota?.rpd) {
                const today = this.today();
                const entry = this.dayCount.get(key);
                const count = entry && entry.day === today ? entry.count : 0;
                if (count >= quota.rpd) {
                    throw new QuotaExceededError(`Daily quota exhausted for "${key}" (rpd=${quota.rpd})`);
                }
                this.dayCount.set(key, { day: today, count: count + 1 });
            }
            if (quota?.rpm && quota.rpm > 0) {
                const minInterval = 60000 / quota.rpm;
                const wait = minInterval - (Date.now() - (this.lastCallAt.get(key) ?? 0));
                if (wait > 0)
                    await sleep(wait);
            }
            this.lastCallAt.set(key, Date.now());
        }
        finally {
            release();
            // queues map is keyed by participant id — bounded by config size, no cleanup needed.
        }
    }
}
export class QuotaScheduler {
    maxTotalCalls;
    ledger;
    totalCalls = 0;
    constructor(maxTotalCalls = 200, ledger = new QuotaLedger()) {
        this.maxTotalCalls = maxTotalCalls;
        this.ledger = ledger;
    }
    async schedule(key, quota, fn) {
        if (this.totalCalls >= this.maxTotalCalls) {
            throw new QuotaExceededError(`Deliberation call budget exhausted (${this.maxTotalCalls} calls). Aborting rather than spending blindly.`);
        }
        await this.ledger.acquire(key, quota);
        this.totalCalls++;
        return fn();
    }
    get callsMade() {
        return this.totalCalls;
    }
}
