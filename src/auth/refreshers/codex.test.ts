import { describe, expect, it } from 'vitest';
import { CodexRefresher } from './codex.js';
import type { CredentialRecord } from '../types.js';

const record = (): CredentialRecord => ({
  schemaVersion: 1,
  revision: 1,
  credentialVersion: 'v1',
  providerProfile: 'codex',
  state: 'ready',
  value: { kind: 'oauth', accessToken: 'old-at', refreshToken: 'old-rt' },
});

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('codex refresher', () => {
  it('posts the token endpoint and rotates tokens', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const refresher = new CodexRefresher({
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(url);
        seenInit = init;
        return jsonResponse(200, { access_token: 'new-at', refresh_token: 'new-rt', id_token: 'new-id', expires_in: 3600 });
      }) as typeof fetch,
    });
    const result = await refresher.refresh(record(), AbortSignal.timeout(5000));
    expect(seenUrl).toBe('https://auth.openai.com/oauth/token');
    expect(seenInit?.method).toBe('POST');
    const body = JSON.parse(String(seenInit?.body)) as Record<string, string>;
    expect(body).toMatchObject({
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      grant_type: 'refresh_token',
      refresh_token: 'old-rt',
      scope: 'openid profile email',
    });
    expect(result.accessToken).toBe('new-at');
    expect(result.refreshToken).toBe('new-rt');
    expect(result.idToken).toBe('new-id');
    expect(result.expiresAt).toBeDefined();
    expect(Date.parse(result.expiresAt!) - Date.now()).toBeGreaterThan(3500_000);
  });

  it('keeps the old refresh token when the response omits rotation', async () => {
    const refresher = new CodexRefresher({
      fetchFn: (async () => jsonResponse(200, { access_token: 'new-at' })) as typeof fetch,
    });
    const result = await refresher.refresh(record(), AbortSignal.timeout(5000));
    expect(result.accessToken).toBe('new-at');
    expect(result.refreshToken).toBeUndefined();
  });

  it('maps failures to the taxonomy', async () => {
    const cases: Array<{ res: Response | Error; code: string }> = [
      { res: jsonResponse(400, { error: 'invalid_grant' }), code: 'AUTH_RELOGIN_REQUIRED' },
      { res: jsonResponse(400, { error: 'refresh_token_reused' }), code: 'AUTH_RELOGIN_REQUIRED' },
      { res: jsonResponse(500, { error: 'server_error' }), code: 'AUTH_REFRESH_UNCERTAIN' },
      { res: jsonResponse(400, { error: 'invalid_client' }), code: 'AUTH_CONFIG_INVALID' },
      { res: jsonResponse(400, { error: 'something_else' }), code: 'AUTH_REFRESH_UNCERTAIN' },
      { res: jsonResponse(200, { access_token: '' }), code: 'AUTH_REFRESH_UNCERTAIN' },
      { res: new Error('network down'), code: 'AUTH_REFRESH_UNCERTAIN' },
      { res: new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) }), code: 'AUTH_TEMPORARY' },
      { res: new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) }), code: 'AUTH_REFRESH_UNCERTAIN' },
    ];
    for (const { res, code } of cases) {
      const refresher = new CodexRefresher({
        fetchFn: (async () => {
          if (res instanceof Error) throw res;
          return res;
        }) as typeof fetch,
      });
      await expect(refresher.refresh(record(), AbortSignal.timeout(5000))).rejects.toMatchObject({ code });
    }
    const badJson = new CodexRefresher({
      fetchFn: (async () => new Response('{broken', { status: 200 })) as typeof fetch,
    });
    await expect(badJson.refresh(record(), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'AUTH_REFRESH_UNCERTAIN' });
  });

  it('refuses to refresh without a refresh token and never calls fetch', async () => {
    let called = false;
    const refresher = new CodexRefresher({
      fetchFn: (async () => { called = true; return jsonResponse(200, { access_token: 'x' }); }) as typeof fetch,
    });
    const rec = record();
    rec.value = { kind: 'oauth', accessToken: 'at' };
    await expect(refresher.refresh(rec, AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'AUTH_CONFIG_INVALID' });
    expect(called).toBe(false);
  });
});
