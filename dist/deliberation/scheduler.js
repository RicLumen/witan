/** Shared account quotas, with a per-deliberation budget for actual attempts. */
import { abortable, currentSignal, delay, throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import { retryAfterMs, withRetry } from '../utils/retry.js';
export class QuotaExceededError extends Error {
    constructor(message) {
        super(message);
        this.name = 'QuotaExceededError';
    }
}
export class QuotaLedger {
    lastCallAt = new Map();
    dayCount = new Map();
    queues = new Map();
    cooldownUntil = new Map();
    limits = new Map();
    cooldown(key, ms) {
        this.cooldownUntil.set(key, Math.max(this.cooldownUntil.get(key) ?? 0, Date.now() + ms));
    }
    async acquire(key, quota, signal = currentSignal(), dispatch) {
        throwIfAborted(signal);
        // An alias with looser/missing hints cannot erase a known account limit.
        const known = this.limits.get(key);
        const min = (a, b) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
        this.limits.set(key, { rpm: min(known?.rpm, quota?.rpm), rpd: min(known?.rpd, quota?.rpd) });
        const previous = this.queues.get(key) ?? Promise.resolve();
        let release;
        const next = new Promise((resolve) => { release = resolve; });
        const tail = previous.then(() => next);
        this.queues.set(key, tail);
        try {
            await abortable(previous, signal);
            while (true) {
                throwIfAborted(signal);
                const limits = this.limits.get(key);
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
        }
        finally {
            release();
            // A cancelled waiter still preserves the dependency on previous.
            void tail.then(() => { if (this.queues.get(key) === tail)
                this.queues.delete(key); });
        }
    }
}
export class QuotaScheduler {
    maxTotalCalls;
    ledger;
    options;
    totalCalls = 0;
    reservations = 0;
    constructor(maxTotalCalls = 200, ledger = new QuotaLedger(), options = {}) {
        this.maxTotalCalls = maxTotalCalls;
        this.ledger = ledger;
        this.options = options;
    }
    async schedule(participant, quota, fn, signal = currentSignal(this.options.signal)) {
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
            let attempt;
            try {
                try {
                    await this.ledger.acquire(key, quota, signal, () => {
                        this.reservations--;
                        dispatched = true;
                        this.totalCalls++;
                        // No await between the quota charge and starting the attempt.
                        attempt = withAbortSignal(signal, fn);
                    });
                }
                finally {
                    if (!dispatched)
                        this.reservations--;
                }
                return await attempt;
            }
            catch (error) {
                const cooldown = retryAfterMs(error);
                if (cooldown > 0)
                    this.ledger.cooldown(key, cooldown);
                throw error;
            }
        }, { ...this.options, signal });
    }
    get callsMade() { return this.totalCalls; }
}
