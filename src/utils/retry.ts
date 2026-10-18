// Retry with exponential backoff. Only transient errors are retried.
// Quota (429) uses longer backoff — free tiers are thin.

export interface RetryOptions {
  maxAttempts?: number;
  backoffMs?: number[];
  shouldRetry?: (error: unknown) => boolean;
}

const DEFAULT_BACKOFF = [1000, 2000, 4000];
const QUOTA_BACKOFF = [5000, 15000, 30000];

export function isQuotaError(error: unknown): boolean {
  const msg = (error as { message?: string })?.message?.toLowerCase() ?? '';
  const status = (error as { status?: number; statusCode?: number }).status ??
    (error as { statusCode?: number }).statusCode;
  return status === 429 || msg.includes('429') || msg.includes('quota') || msg.includes('rate limit');
}

export function isTransientError(error: unknown): boolean {
  if (error == null) return false;
  const err = error as { code?: string; message?: string };
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED'].includes(err.code ?? '')) return true;
  if (isQuotaError(error)) return true;
  const msg = err.message?.toLowerCase() ?? '';
  return msg.includes('timeout') || msg.includes('503') || msg.includes('502');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: () => Promise<T>, opts?: RetryOptions): Promise<T> {
  const maxAttempts = opts?.maxAttempts ?? 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const retryable = opts?.shouldRetry ? opts.shouldRetry(err) : isTransientError(err);
      if (!retryable || attempt === maxAttempts) throw err;
      const backoff = opts?.backoffMs ??
        (isQuotaError(err) ? QUOTA_BACKOFF : DEFAULT_BACKOFF);
      await sleep(backoff[Math.min(attempt - 1, backoff.length - 1)]);
    }
  }
  throw lastError;
}
