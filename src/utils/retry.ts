// Retry with exponential backoff. Only transient errors are retried.
// Quota (429) uses longer backoff — free tiers are thin.
import { currentSignal, delay, throwIfAborted } from './cancellation.js';
import { classifyTransportFailure, errorCauseCodes } from '../providers/reachability.js';
import { SecurityFailure } from '../admission/security.js';
import { ResumeRefusedError } from '../deliberation/checkpoint.js';

export interface RetryOptions {
  maxAttempts?: number;
  backoffMs?: number[];
  shouldRetry?: (error: unknown) => boolean;
  signal?: AbortSignal;
}

const DEFAULT_BACKOFF = [1000, 2000, 4000];
const QUOTA_BACKOFF = [5000, 15000, 30000];

export function isQuotaError(error: unknown): boolean {
  const msg = (error as { message?: string })?.message?.toLowerCase() ?? '';
  const status = (error as { status?: number; statusCode?: number })?.status ??
    (error as { statusCode?: number })?.statusCode;
  return status === 429 || msg.includes('429') || msg.includes('quota') || msg.includes('rate limit');
}

export function isTransientError(error: unknown): boolean {
  if (error == null) return false;
  // Security failures are never transient: retrying a tampered or
  // un-isolated call cannot make it safe.
  if (error instanceof SecurityFailure) return false;
  const err = error as { code?: string; upstreamCode?: string; status?: number; statusCode?: number; message?: string; name?: string };
  if (err.name === 'AbortError' || err.name === 'QuotaExceededError') return false;
  if (['insufficient_quota', 'quota_exhausted', 'billing_hard_limit_reached'].includes(err.upstreamCode ?? err.code ?? '') ||
      /insufficient_quota|quota_exhausted|billing_hard_limit_reached|daily quota|daily limit|per.day quota|quota exhausted/i.test(err.message ?? '')) return false;
  const transport = classifyTransportFailure(error);
  if (err.code === 'LOCAL_UNREACHABLE' || transport === 'connect' || transport === 'aborted') return false;
  if (transport === 'interrupted' || errorCauseCodes(error).includes('ETIMEDOUT')) return true;
  // Fetch may omit its underlying cause; do not retry arbitrary programming TypeErrors.
  if (error instanceof TypeError && error.message === 'fetch failed') return true;
  if (isQuotaError(error)) return true;
  const status = err.status ?? err.statusCode ?? 0;
  if (status >= 500 && status <= 599) return true;
  const msg = err.message?.toLowerCase() ?? '';
  return msg.includes('timeout') || msg.includes('503') || msg.includes('502');
}

/** Respect both standard Retry-After (seconds/date) and provider millisecond hints. */
export function retryAfterMs(error: unknown): number {
  const err = error as { retryHeaders?: Record<string, string>; headers?: Headers | Record<string, string> } | null;
  const headers = err?.retryHeaders ?? err?.headers;
  const read = (key: string) => headers instanceof Headers ? headers.get(key) :
    Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === key)?.[1];
  const milliseconds = Number(read('retry-after-ms'));
  if (Number.isFinite(milliseconds) && milliseconds > 0) return milliseconds;
  const value = read('retry-after');
  if (!value) return 0;
  const seconds = Number(value);
  const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(wait) ? Math.max(0, wait) : 0;
}

export async function withRetry<T>(fn: () => Promise<T>, opts?: RetryOptions): Promise<T> {
  const maxAttempts = opts?.maxAttempts ?? 3;
  const signal = currentSignal(opts?.signal);
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfAborted(signal);
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      // Round-3 item 4: a SecurityFailure (or a resume refusal) must
      // never be replaced by an AbortError merely because the run
      // signal was aborted concurrently — security takes priority
      // over pause, and a refusal must reach the refusal branch, not
      // the pause branch. The abort check below applies only to
      // errors whose class may be superseded by cancellation.
      if (err instanceof SecurityFailure || err instanceof ResumeRefusedError) throw err;
      throwIfAborted(signal);
      const retryable = opts?.shouldRetry ? opts.shouldRetry(err) : isTransientError(err);
      if (!retryable || attempt === maxAttempts) throw err;
      const backoff = opts?.backoffMs ??
        (isQuotaError(err) ? QUOTA_BACKOFF : DEFAULT_BACKOFF);
      await delay(Math.max(retryAfterMs(err), backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0), signal);
    }
  }
  throw lastError;
}
