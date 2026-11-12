/**
 * withRetry must never replace a SecurityFailure (or a resume refusal)
 * with an AbortError merely because the run signal aborted concurrently
 * (round-3 item 4): security takes priority over pause, and a refusal
 * must reach the refusal branch, not the pause branch.
 */
import { describe, expect, it, vi } from 'vitest';
import { isQuotaError, isTransientError, retryAfterMs, withRetry } from './retry.js';
import { ResponsesCallError } from '../providers/api/openai-responses.js';
import { readUpstreamFailure } from '../providers/api/upstream-error-detail.js';
import { SecurityFailure } from '../admission/security.js';
import { ResumeRefusedError } from '../deliberation/checkpoint.js';

describe('withRetry security/refusal priority', () => {
  it('does not replace SecurityFailure with AbortError when the signal aborts mid-attempt', async () => {
    const controller = new AbortController();
    await expect(withRetry(async () => {
      controller.abort();
      throw new SecurityFailure('breach');
    }, { signal: controller.signal })).rejects.toThrow(SecurityFailure);
  });

  it('does not replace ResumeRefusedError with AbortError when the signal aborts mid-attempt', async () => {
    const controller = new AbortController();
    await expect(withRetry(async () => {
      controller.abort();
      throw new ResumeRefusedError('refusing resume');
    }, { signal: controller.signal })).rejects.toThrow(ResumeRefusedError);
  });
});

describe('structured upstream retry metadata', () => {
  it.each(['insufficient_quota', 'quota_exhausted', 'billing_hard_limit_reached'])(
    'does not retry permanent quota %s behind UPSTREAM_ERROR / 429',
    async (upstreamCode) => {
      const error = new ResponsesCallError('UPSTREAM_ERROR', 'HTTP 429', { status: 429, upstreamCode });
      const fn = vi.fn(async () => { throw error; });
      await expect(withRetry(fn, { backoffMs: [0] })).rejects.toBe(error);
      expect(fn).toHaveBeenCalledTimes(1);
    },
  );

  it('uses Retry-After from a transport failure before the normal backoff', async () => {
    vi.useFakeTimers();
    try {
      const failure = await readUpstreamFailure(new Response('{"error":{"code":"rate_limit_exceeded"}}', {
        status: 429, headers: { 'Retry-After': '17' },
      }));
      const error = new ResponsesCallError('UPSTREAM_ERROR', failure.detail, failure);
      const fn = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('ok');
      const result = withRetry(fn);
      await vi.advanceTimersByTimeAsync(16999);
      expect(fn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prefers structured headers and supports HTTP dates and legacy SDK hints', () => {
    const date = new Date(Date.now() + 60000).toUTCString();
    expect(retryAfterMs({ retryHeaders: { 'retry-after': date } })).toBeGreaterThan(58000);
    expect(retryAfterMs({ retryHeaders: { 'retry-after': '17' }, headers: { 'retry-after-ms': '1' } })).toBe(17000);
    expect(retryAfterMs({ headers: { 'retry-after-ms': '125' } })).toBe(125);
  });

  it('keeps status and message fallbacks, including permanent quota in a message', () => {
    expect(isTransientError({ status: 503, message: 'unavailable' })).toBe(true);
    expect(isTransientError({ message: 'HTTP 429 rate limit' })).toBe(true);
    expect(isTransientError({ message: 'HTTP 429 code=insufficient_quota' })).toBe(false);
    expect(isTransientError({ message: 'timeout' })).toBe(true);
    expect(isTransientError({ status: 400, message: 'bad request' })).toBe(false);
    expect(isQuotaError(null)).toBe(false);
  });
});

describe('transport retry policy', () => {
  it.each(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', 'EPROTO', 'ETIMEDOUT'])('reads nested %s behind wrapper codes', (code) => {
    const error = new ResponsesCallError('UPSTREAM_ERROR', 'transport failed', {
      cause: new Error('wrapper', { cause: { code } }),
    });
    expect(isTransientError(error)).toBe(true);
  });
  it('does not retry connection failures, wrapped aborts or programming TypeErrors', () => {
    expect(isTransientError(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))).toBe(false);
    expect(isTransientError(new TypeError('fetch failed', { cause: { code: 'ABORT_ERR' } }))).toBe(false);
    expect(isTransientError(new TypeError('invalid input'))).toBe(false);
    expect(isTransientError(new TypeError('fetch failed'))).toBe(true);
  });
});
