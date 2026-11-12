import { describe, expect, it } from 'vitest';
import { readUpstreamFailure, upstreamErrorDetail } from './upstream-error-detail.js';

describe('structured upstream failure', () => {
  it('preserves the detail format and exposes only whitelisted metadata', async () => {
    const response = () => new Response(JSON.stringify({
      error: { code: 'insufficient_quota', message: 'SECRET_REQUEST', type: 'quota_error' },
    }), { status: 429, headers: { 'Retry-After': '12', Authorization: 'SECRET_TOKEN' } });
    const failure = await readUpstreamFailure(response());
    expect(failure).toEqual({
      status: 429, upstreamCode: 'insufficient_quota',
      retryHeaders: { 'retry-after': '12' },
      detail: 'HTTP 429 (type=quota_error, code=insufficient_quota, retry_after=12)',
    });
    expect(await upstreamErrorDetail(response())).toBe(failure.detail);
    expect(JSON.stringify(failure)).not.toContain('SECRET');
  });

  it('drops unsafe machine fields and retry headers from structured metadata too', async () => {
    const failure = await readUpstreamFailure(new Response(JSON.stringify({
      error: { code: 'sk-secret', status: 'Bearer-secret', message: 'SECRET' },
    }), { status: 429, headers: { 'Retry-After': 'sk-secret' } }));
    expect(failure).toEqual({ status: 429, detail: 'HTTP 429', upstreamCode: undefined });
  });

  it('keeps retry metadata when the body is not JSON', async () => {
    expect(await readUpstreamFailure(new Response('not JSON', {
      status: 503, headers: { 'Retry-After': '12' },
    }))).toMatchObject({ status: 503, retryHeaders: { 'retry-after': '12' } });
  });
});
