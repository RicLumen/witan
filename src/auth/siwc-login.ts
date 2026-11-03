/**
 * Sign in with ChatGPT for a local open-source client.
 *
 * First registration uses client_id=dynamic_agent_client and
 * agent_name_hint=witan. The callback's issued oaiapp_ id is what gets
 * stored and reused. PKCE is S256. The callback is
 * http://127.0.0.1:<port>/auth/callback — the listener starts before the
 * browser is opened. Tokens land in the witan credential store (0600).
 * This module does not read ~/.codex/auth.json and does not use the
 * Codex CLI client id.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { CredentialStore } from './credential-store.js';
import { AuthError } from './errors.js';
import type { IdTokenClaims } from './jwt.js';
import { verifyRs256IdToken } from './jwt.js';
import {
  ISSUED_CLIENT_RE, parseSiwcTokenResponse, SIWC_DIRECT_SCOPE, SIWC_PROFILE, SIWC_RESOURCE, SIWC_TOKEN_URL,
} from './siwc-token.js';
import type { CredentialRecord, CredentialRef } from './types.js';
import { posixModeMatches, writeFileAtomicSync } from '../persistence/durable-fs.js';

export const SIWC_AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
export const SIWC_ISSUER = 'https://auth.openai.com';
export const SIWC_JWKS_URL = 'https://auth.openai.com/.well-known/jwks.json';
export const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
export const AGENT_NAME_HINT = 'witan';
const HOST_FILE = 'siwc-host.json';
const CALLBACK_PATH = '/auth/callback';
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';

export interface SignInResult {
  ref: CredentialRef;
  record: CredentialRecord;
}

export interface SignInOptions {
  authDir: string;
  /** Reauthorize this credential with its saved issued client id. */
  credentialId?: string;
  fetchFn?: typeof fetch;
  openUrl?: (url: string) => void;
  onAuthorizeUrl?: (url: string) => void;
  now?: () => number;
  signal?: AbortSignal;
  /** Test double. Production verifies RS256 against the OpenAI JWKS. */
  verifyIdToken?: (token: string, nonce: string, audience: string) => Promise<IdTokenClaims> | IdTokenClaims;
}

interface PendingAuth {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  registration: boolean;
}

function hostIdPath(authDir: string): string {
  return join(authDir, HOST_FILE);
}

/**
 * Stable urn:uuid host id. Created once per auth dir, then reused.
 * `platform` defaults to process.platform; tests inject it. On win32
 * the 0600 check is skipped (stat bits are not Unix modes; ACLs are
 * not checked). POSIX still refuses any other mode.
 */
export function loadOrCreateHostId(authDir: string, platform: NodeJS.Platform = process.platform): string {
  const path = hostIdPath(authDir);
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (st === undefined) {
    const id = `urn:uuid:${randomUUID()}`;
    writeFileAtomicSync(path, JSON.stringify({ ext_agent_host_id: id }) + '\n');
    return id;
  }
  if (st.isSymbolicLink()) throw new AuthError('AUTH_CONFIG_INVALID', 'siwc host file must not be a symlink');
  if (!st.isFile()) throw new AuthError('AUTH_CONFIG_INVALID', 'siwc host file must be a regular file');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new AuthError('AUTH_CONFIG_INVALID', 'siwc host file must be owned by the current user');
  }
  if (!posixModeMatches(st.mode, 0o600, platform)) throw new AuthError('AUTH_CONFIG_INVALID', 'siwc host file must have mode 0600');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new AuthError('AUTH_CONFIG_INVALID', 'siwc host file is not valid JSON');
  }
  const id = (parsed as { ext_agent_host_id?: unknown }).ext_agent_host_id;
  if (typeof id !== 'string' || !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new AuthError('AUTH_CONFIG_INVALID', 'siwc host id is not a urn:uuid');
  }
  return id;
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function defaultVerify(fetchFn: typeof fetch, token: string, nonce: string, audience: string, nowMs: number, signal: AbortSignal): Promise<IdTokenClaims> {
  let res: Response;
  try {
    res = await fetchFn(SIWC_JWKS_URL, { redirect: 'error', signal });
  } catch {
    throw new AuthError('AUTH_CONFIG_INVALID', 'openid signing keys were not reachable');
  }
  if (!res.ok) throw new AuthError('AUTH_CONFIG_INVALID', 'openid signing keys were not available');
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new AuthError('AUTH_CONFIG_INVALID', 'openid signing keys were not valid JSON');
  }
  const keys = (body as { keys?: unknown }).keys;
  if (!Array.isArray(keys)) throw new AuthError('AUTH_CONFIG_INVALID', 'openid signing keys were not a set');
  return verifyRs256IdToken(token, keys as Record<string, unknown>[], {
    issuer: SIWC_ISSUER,
    audience,
    nonce,
    nowMs,
  });
}

function listen(pending: PendingAuth, signal: AbortSignal): Promise<{ code: string; clientId?: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | undefined, value?: { code: string; clientId?: string }): void => {
      if (settled) return;
      settled = true;
      server.close();
      if (err) reject(err);
      else resolve(value!);
    };
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        res.writeHead(400).end('bad request');
        return;
      }
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('witan sign-in finished. You can close this window.');
      const state = url.searchParams.get('state');
      if (state !== pending.state) {
        finish(new AuthError('AUTH_CONFIG_INVALID', 'siwc callback state did not match'));
        return;
      }
      const error = url.searchParams.get('error');
      if (error) {
        finish(new AuthError('AUTH_CONFIG_INVALID', error === 'access_denied' ? 'siwc sign-in was denied' : 'siwc sign-in failed'));
        return;
      }
      const code = url.searchParams.get('code');
      if (!code) {
        finish(new AuthError('AUTH_CONFIG_INVALID', 'siwc callback has no code'));
        return;
      }
      const clientId = url.searchParams.get('client_id') ?? undefined;
      finish(undefined, { code, clientId });
    });
    const onAbort = (): void => finish(new AuthError('REQUEST_CANCELLED', 'siwc sign-in cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    server.on('error', (err) => finish(err));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        finish(new AuthError('AUTH_CONFIG_INVALID', 'siwc callback failed to bind'));
        return;
      }
      pending.redirectUri = `http://127.0.0.1:${address.port}${CALLBACK_PATH}`;
    });
  });
}

export async function signInWithChatGpt(options: SignInOptions): Promise<SignInResult> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const store = new CredentialStore(options.authDir);
  const hostId = loadOrCreateHostId(options.authDir);
  let savedClientId: string | undefined;
  let idTokenHint: string | undefined;
  let subject: string | undefined;
  if (options.credentialId) {
    const existing = store.load({ store: 'witan', id: options.credentialId });
    if (!existing) throw new AuthError('CREDENTIAL_NOT_FOUND', 'credential not found');
    if (!existing.clientId || !ISSUED_CLIENT_RE.test(existing.clientId)) {
      throw new AuthError('AUTH_CONFIG_INVALID', 'credential has no issued siwc client id');
    }
    savedClientId = existing.clientId;
    subject = existing.subject;
    if (existing.value !== null && existing.value.kind === 'oauth' && existing.value.idToken) {
      idTokenHint = existing.value.idToken;
    }
  }
  const registration = savedClientId === undefined;
  const clientId = savedClientId ?? DYNAMIC_CLIENT_ID;
  const { verifier, challenge } = pkce();
  const pending: PendingAuth = {
    state: randomBytes(32).toString('base64url'),
    nonce: randomBytes(32).toString('base64url'),
    verifier,
    redirectUri: '',
    clientId,
    registration,
  };
  const timeout = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const callback = listen(pending, signal);
  await new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const wait = (): void => {
      if (pending.redirectUri) resolve();
      else if (Date.now() - started > 2000) reject(new AuthError('AUTH_CONFIG_INVALID', 'siwc callback failed to bind'));
      else setTimeout(wait, 10);
    };
    wait();
  });
  const authorize = new URL(SIWC_AUTHORIZE_URL);
  const params: Record<string, string> = {
    client_id: clientId,
    response_type: 'code',
    redirect_uri: pending.redirectUri,
    scope: SCOPE,
    resource: SIWC_RESOURCE,
    state: pending.state,
    nonce: pending.nonce,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    ext_agent_host_id: hostId,
  };
  if (registration) params.agent_name_hint = AGENT_NAME_HINT;
  if (idTokenHint) params.id_token_hint = idTokenHint;
  for (const [key, value] of Object.entries(params)) authorize.searchParams.set(key, value);
  const authorizeUrl = authorize.toString();
  options.onAuthorizeUrl?.(authorizeUrl);
  try {
    options.openUrl?.(authorizeUrl);
  } catch {
    // The URL was already handed to onAuthorizeUrl. A missing browser is not a failed exchange.
  }
  const returned = await callback;
  const issued = returned.clientId;
  let exchangeClient = savedClientId;
  if (registration) {
    if (!issued || !ISSUED_CLIENT_RE.test(issued)) {
      throw new AuthError('AUTH_CONFIG_INVALID', 'siwc registration did not return an issued client id');
    }
    exchangeClient = issued;
  } else if (issued !== undefined && issued !== savedClientId) {
    throw new AuthError('AUTH_CONFIG_INVALID', 'siwc callback client id does not match the saved registration');
  }
  if (!exchangeClient) throw new AuthError('AUTH_CONFIG_INVALID', 'siwc registration did not return an issued client id');
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: exchangeClient,
    code: returned.code,
    code_verifier: pending.verifier,
    redirect_uri: pending.redirectUri,
    resource: SIWC_RESOURCE,
  });
  let tokenRes: Response;
  try {
    tokenRes = await fetchFn(SIWC_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
      redirect: 'error',
      signal,
    });
  } catch {
    throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'siwc token request failed');
  }
  let tokenBody: unknown;
  try {
    tokenBody = await tokenRes.json();
  } catch {
    throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'siwc token response was not valid JSON');
  }
  if (!tokenRes.ok) {
    throw new AuthError('AUTH_CONFIG_INVALID', 'siwc token request was rejected');
  }
  const tokens = parseSiwcTokenResponse(tokenBody);
  if (!tokens.idToken) throw new AuthError('AUTH_CONFIG_INVALID', 'siwc token response has no id token');
  if (!tokens.scopes.includes(SIWC_DIRECT_SCOPE)) {
    throw new AuthError('AUTH_RELOGIN_REQUIRED', 'siwc token response is missing chatgpt.tokens.use.direct');
  }
  const claims = options.verifyIdToken
    ? await options.verifyIdToken(tokens.idToken, pending.nonce, exchangeClient)
    : await defaultVerify(fetchFn, tokens.idToken, pending.nonce, exchangeClient, now(), signal);
  if (subject && claims.sub !== subject) {
    throw new AuthError('AUTH_CONFIG_INVALID', 'siwc account does not match the saved registration');
  }
  const value = {
    kind: 'oauth' as const,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    idToken: tokens.idToken,
    scopes: tokens.scopes,
    ...(tokens.expiresIn !== undefined ? { expiresAt: new Date(now() + tokens.expiresIn * 1000).toISOString() } : {}),
    ...(claims.email ? { email: claims.email } : {}),
    lastRefresh: new Date(now()).toISOString(),
  };
  if (options.credentialId) {
    const ref: CredentialRef = { store: 'witan', id: options.credentialId };
    await store.withExclusive(ref, async (tx) => {
      tx.record.providerProfile = SIWC_PROFILE;
      tx.record.state = 'ready';
      tx.record.value = value;
      tx.record.clientId = exchangeClient;
      tx.record.subject = claims.sub;
      tx.record.refreshAttempt = undefined;
      tx.record.retryAfter = undefined;
      tx.record.reauthReason = undefined;
      tx.record.credentialVersion = randomUUID();
    });
    const record = store.load(ref);
    if (!record) throw new AuthError('AUTH_STORAGE_FAILED', 'siwc credential was not stored');
    return { ref, record };
  }
  return store.create(SIWC_PROFILE, value, { clientId: exchangeClient, subject: claims.sub });
}
