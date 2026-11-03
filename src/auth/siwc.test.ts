import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CredentialStore } from './credential-store.js';
import { logoutCredential } from './commands.js';
import { SiwcRefresher } from './refreshers/siwc.js';
import { loadOrCreateHostId, signInWithChatGpt, SIWC_AUTHORIZE_URL } from './siwc-login.js';
import { SIWC_DIRECT_SCOPE, SIWC_PROFILE, SIWC_TOKEN_URL } from './siwc-token.js';
import { TokenManager } from './token-manager.js';

const CLI_CLIENT = 'app_EMoamEEZ73f0CkXaXp7hrann';
const SCOPE = `openid profile email offline_access resource.invoke ${SIWC_DIRECT_SCOPE}`;

function tokenBody(over: Record<string, unknown> = {}) {
  return {
    access_token: 'at-new',
    refresh_token: 'rt-new',
    id_token: 'id-new',
    expires_in: 3600,
    scope: SCOPE,
    ...over,
  };
}

describe('siwc login', () => {
  it('registers once, exchanges with the issued client, and reuses the host id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-siwc-'));
    const calls: Array<{ url: string; body: string }> = [];
    try {
      const first = loadOrCreateHostId(new CredentialStore(dir) && dir);
      const again = loadOrCreateHostId(dir);
      expect(again).toBe(first);
      expect(first.startsWith('urn:uuid:')).toBe(true);
      expect(lstatSync(join(dir, 'siwc-host.json')).mode & 0o777).toBe(0o600);

      let challenge = '';
      let redirect = '';
      const result = await signInWithChatGpt({
        authDir: dir,
        now: () => Date.parse('2026-11-02T00:00:00.000Z'),
        verifyIdToken: (token, nonce, audience) => {
          expect(token).toBe('id-new');
          expect(nonce).toBeTruthy();
          expect(audience).toBe('oaiapp_test');
          return { sub: 'user-1', email: 'a@example.com' };
        },
        fetchFn: async (url, init) => {
          const body = String(init?.body ?? '');
          calls.push({ url: String(url), body });
          expect(String(url)).toBe(SIWC_TOKEN_URL);
          expect(body).not.toContain(CLI_CLIENT);
          expect(body).not.toContain('dynamic_agent_client');
          expect(body).toContain('client_id=oaiapp_test');
          return new Response(JSON.stringify(tokenBody()), { status: 200, headers: { 'content-type': 'application/json' } });
        },
        async openUrl(url) {
          const parsed = new URL(url);
          expect(parsed.origin + parsed.pathname).toBe(SIWC_AUTHORIZE_URL);
          expect(parsed.searchParams.get('client_id')).toBe('dynamic_agent_client');
          expect(parsed.searchParams.get('agent_name_hint')).toBe('witan');
          expect(parsed.searchParams.get('ext_agent_host_id')).toBe(first);
          expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
          expect(parsed.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
          expect(parsed.searchParams.get('resource')).toBe('https://api.openai.com/v1');
          expect(parsed.searchParams.get('scope')).toContain(SIWC_DIRECT_SCOPE);
          expect(url).not.toContain(CLI_CLIENT);
          redirect = parsed.searchParams.get('redirect_uri')!;
          challenge = parsed.searchParams.get('code_challenge')!;
          const callback = `${redirect}?code=the-code&state=${parsed.searchParams.get('state')}&client_id=oaiapp_test`;
          const res = await fetch(callback);
          expect(res.status).toBe(200);
        },
      });
      const exchanged = new URLSearchParams(calls[0]?.body ?? '');
      expect(exchanged.get('redirect_uri')).toBe(redirect);
      expect(exchanged.get('code')).toBe('the-code');
      expect(createHash('sha256').update(exchanged.get('code_verifier') ?? '').digest('base64url')).toBe(challenge);
      expect(result.record.providerProfile).toBe(SIWC_PROFILE);
      expect(result.record.clientId).toBe('oaiapp_test');
      expect(result.record.subject).toBe('user-1');
      expect(result.record.value).toMatchObject({
        kind: 'oauth',
        accessToken: 'at-new',
        refreshToken: 'rt-new',
        scopes: expect.arrayContaining([SIWC_DIRECT_SCOPE]),
        email: 'a@example.com',
      });
      const path = join(dir, 'credentials', `${result.ref.id}.json`);
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
      const meta = await logoutCredential(new CredentialStore(dir), result.ref.id);
      expect(meta.state).toBe('signed-out');
      const tombstone = new CredentialStore(dir).load(result.ref);
      expect(tombstone?.value).toBeNull();
      expect(tombstone?.clientId).toBe('oaiapp_test');
      expect(readFileSync(path, 'utf8')).not.toContain('at-new');
      expect(readFileSync(path, 'utf8')).not.toContain('rt-new');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses a host id whose mode is not 0600 on win32 and refuses it on POSIX', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-siwc-'));
    try {
      const id = loadOrCreateHostId(dir);
      const path = join(dir, 'siwc-host.json');
      chmodSync(path, 0o644);
      expect(() => loadOrCreateHostId(dir)).toThrow(/0600/);
      expect(loadOrCreateHostId(dir, 'win32')).toBe(id);
      expect(lstatSync(path).mode & 0o777).toBe(0o644);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not exchange when registration returns no issued client id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-siwc-'));
    const fetchFn = async () => {
      throw new Error('token endpoint must not be called');
    };
    try {
      await expect(signInWithChatGpt({
        authDir: dir,
        fetchFn: fetchFn as typeof fetch,
        verifyIdToken: () => ({ sub: 'u' }),
        async openUrl(url) {
          const parsed = new URL(url);
          const redirect = parsed.searchParams.get('redirect_uri')!;
          await fetch(`${redirect}?code=c&state=${parsed.searchParams.get('state')}`);
        },
      })).rejects.toThrow(/issued client id/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('siwc refresh', () => {
  it('replaces the whole token set at the official token endpoint and does not resend a rejected refresh token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-siwc-'));
    const seen: string[] = [];
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create(SIWC_PROFILE, {
        kind: 'oauth',
        accessToken: 'old-at',
        refreshToken: 'old-rt',
        scopes: [SIWC_DIRECT_SCOPE, 'openid'],
        expiresAt: '2020-01-01T00:00:00.000Z',
      }, { clientId: 'oaiapp_test', subject: 'user-1' });
      const refresher = new SiwcRefresher({
        now: () => Date.parse('2026-11-02T00:00:00.000Z'),
        fetchFn: async (url, init) => {
          seen.push(String(url));
          const body = String(init?.body ?? '');
          expect(String(url)).toBe(SIWC_TOKEN_URL);
          expect(body).toContain('grant_type=refresh_token');
          expect(body).toContain('client_id=oaiapp_test');
          expect(body).toContain('refresh_token=old-rt');
          expect(body).toContain('resource=https%3A%2F%2Fapi.openai.com%2Fv1');
          expect(body).not.toContain('scope=');
          expect(body).not.toContain(CLI_CLIENT);
          expect(body).not.toContain('dynamic_agent_client');
          return new Response(JSON.stringify(tokenBody({
            access_token: 'at-2',
            refresh_token: 'rt-2',
            scope: `${SIWC_DIRECT_SCOPE} openid`,
          })), { status: 200 });
        },
      });
      const manager = new TokenManager(store, {
        refreshers: { [SIWC_PROFILE]: refresher },
        now: () => Date.parse('2026-11-02T00:00:00.000Z'),
      });
      const lease = await manager.getLease(ref, 'bearer');
      const headers: Record<string, string> = {};
      lease.apply(headers);
      expect(headers.authorization).toBe('Bearer at-2');
      const stored = store.load(ref);
      expect(stored?.value).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2', scopes: [SIWC_DIRECT_SCOPE, 'openid'] });
      expect(stored?.clientId).toBe('oaiapp_test');
      expect(JSON.stringify(stored)).not.toContain('old-rt');
      expect(seen).toEqual([SIWC_TOKEN_URL]);

      const rejected = new SiwcRefresher({
        fetchFn: async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
      });
      await expect(rejected.refresh(store.load(ref)!, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'AUTH_RELOGIN_REQUIRED' });
      const uncertain = new SiwcRefresher({
        fetchFn: async () => { throw new Error('socket'); },
      });
      const current = store.load(ref)!;
      await expect(uncertain.refresh(current, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'AUTH_REFRESH_UNCERTAIN' });
      expect(store.load(ref)?.value).toMatchObject({ refreshToken: 'rt-2' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
