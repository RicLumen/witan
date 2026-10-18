// Retry with exponential backoff. Only transient errors are retried.
// Quota (429) uses longer backoff — free tiers are thin.
const DEFAULT_BACKOFF = [1000, 2000, 4000];
const QUOTA_BACKOFF = [5000, 15000, 30000];
export function isQuotaError(error) {
    const msg = error?.message?.toLowerCase() ?? '';
    const status = error.status ??
        error.statusCode;
    return status === 429 || msg.includes('429') || msg.includes('quota') || msg.includes('rate limit');
}
export function isTransientError(error) {
    if (error == null)
        return false;
    const err = error;
    if (['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED'].includes(err.code ?? ''))
        return true;
    if (isQuotaError(error))
        return true;
    const msg = err.message?.toLowerCase() ?? '';
    return msg.includes('timeout') || msg.includes('503') || msg.includes('502');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function withRetry(fn, opts) {
    const maxAttempts = opts?.maxAttempts ?? 3;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await fn();
        }
        catch (err) {
            lastError = err;
            const retryable = opts?.shouldRetry ? opts.shouldRetry(err) : isTransientError(err);
            if (!retryable || attempt === maxAttempts)
                throw err;
            const backoff = opts?.backoffMs ??
                (isQuotaError(err) ? QUOTA_BACKOFF : DEFAULT_BACKOFF);
            await sleep(backoff[Math.min(attempt - 1, backoff.length - 1)]);
        }
    }
    throw lastError;
}
