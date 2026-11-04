import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CredentialStore } from './credential-store.js';
import { GeminiOAuthRefresher, GEMINI_OAUTH_PROFILE, GEMINI_TOKEN_URL, geminiClientIdAllowed } from './refreshers/gemini-oauth.js';
import { TokenManager } from './token-manager.js';
import type { CredentialRecord } from './types.js';

const CODEX_CLI_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

describe('gemini oauth credential', () => {
  it('stores the user client secret at 0600 and does not accept a borrowed client id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-gemini-auth-'));
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create(GEMINI_OAUTH_PROFILE, {
        kind: 'oauth',
        accessToken: 'ya29-secret',
        refreshToken: 'rt-secret',
        accountId: 'my-project',
        googleClientId: 'user-client.apps.googleusercontent.com',
        googleClientSecret: 'client-secret-value',
      });
      const path = join(dir, 'credentials', `${ref.id}.json`);
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
      const meta = store.inspect(ref);
      expect(JSON.stringify(meta)).not.toContain('ya29-secret');
      expect(JSON.stringify(meta)).not.toContain('rt-secret');
      expect(JSON.stringify(meta)).not.toContain('client-secret-value');
      expect(store.load(ref)?.clientId).toBeUndefined();
      expect(() => store.create(GEMINI_OAUTH_PROFILE, {
        kind: 'oauth', accessToken: 'at', googleClientId: CODEX_CLI_CLIENT_ID, googleClientSecret: 's',
      })).toThrow(/own client id/);
      expect(() => store.create(GEMINI_OAUTH_PROFILE, {
        kind: 'oauth', accessToken: 'at', googleClientId: 'oaiapp_borrowed', googleClientSecret: 's',
      })).toThrow(/own client id/);
      expect(geminiClientIdAllowed('dynamic_agent_client')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refreshes at the Google token endpoint and keeps the client secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-gemini-refresh-'));
    const seen: string[] = [];
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create(GEMINI_OAUTH_PROFILE, {
        kind: 'oauth',
        accessToken: 'old-at',
        refreshToken: 'old-rt',
        accountId: 'my-project',
        googleClientId: 'user-client.apps.googleusercontent.com',
        googleClientSecret: 'client-secret-value',
        expiresAt: '2020-01-01T00:00:00.000Z',
      });
      const refresher = new GeminiOAuthRefresher({
        now: () => Date.parse('2026-11-02T00:00:00.000Z'),
        fetchFn: async (url, init) => {
          seen.push(String(url));
          const body = String(init?.body ?? '');
          expect(String(url)).toBe(GEMINI_TOKEN_URL);
          expect(body).toContain('grant_type=refresh_token');
          expect(body).toContain('client_id=user-client.apps.googleusercontent.com');
          expect(body).toContain('client_secret=client-secret-value');
          expect(body).toContain('refresh_token=old-rt');
          expect(body).not.toContain(CODEX_CLI_CLIENT_ID);
          expect(body).not.toContain('v1internal');
          expect(String(url)).not.toContain('auth.openai.com');
          expect(String(url)).not.toContain('generativelanguage.googleapis.com');
          return new Response(JSON.stringify({ access_token: 'at-2', expires_in: 3600, scope: 'https://www.googleapis.com/auth/cloud-platform' }), { status: 200 });
        },
      });
      const manager = new TokenManager(store, {
        refreshers: { [GEMINI_OAUTH_PROFILE]: refresher },
        now: () => Date.parse('2026-11-02T00:00:00.000Z'),
      });
      const lease = await manager.getLease(ref, 'bearer');
      const headers: Record<string, string> = {};
      lease.apply(headers);
      expect(headers.authorization).toBe('Bearer at-2');
      const stored = store.load(ref);
      expect(stored?.value).toMatchObject({
        accessToken: 'at-2',
        refreshToken: 'old-rt',
        googleClientId: 'user-client.apps.googleusercontent.com',
        googleClientSecret: 'client-secret-value',
        accountId: 'my-project',
      });
      expect(seen).toEqual([GEMINI_TOKEN_URL]);

      let calls = 0;
      const rejected = new GeminiOAuthRefresher({
        fetchFn: async () => {
          calls += 1;
          return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'SECRET_BODY' }), { status: 400 });
        },
      });
      await expect(rejected.refresh(store.load(ref)!, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'AUTH_RELOGIN_REQUIRED' });
      expect(calls).toBe(1);
      expect(store.load(ref)?.value).toMatchObject({ refreshToken: 'old-rt' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats a refused connection as temporary and a reset after send as uncertain', async () => {
    const record = (): CredentialRecord => ({
      schemaVersion: 1,
      revision: 1,
      credentialVersion: 'v1',
      providerProfile: GEMINI_OAUTH_PROFILE,
      state: 'ready',
      value: {
        kind: 'oauth',
        accessToken: 'old-at',
        refreshToken: 'old-rt',
        googleClientId: 'user-client.apps.googleusercontent.com',
        googleClientSecret: 'client-secret-value',
      },
    });
    const refused = new GeminiOAuthRefresher({
      fetchFn: async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) });
      },
    });
    await expect(refused.refresh(record(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'AUTH_TEMPORARY' });
    const reset = new GeminiOAuthRefresher({
      fetchFn: async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) });
      },
    });
    await expect(reset.refresh(record(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'AUTH_REFRESH_UNCERTAIN' });
  });
});
