/**
 * Refresh for the user's own Gemini API OAuth client.
 *
 * Posts grant_type=refresh_token to Google's token endpoint with the
 * client id and secret stored on the credential. Those belong to the
 * user's Cloud Desktop client. This refresher does not read ~/.gemini,
 * does not call generativelanguage v1internal, and rejects the Codex CLI
 * client id, dynamic_agent_client, and an oaiapp_ id.
 *
 * Official quickstart does not say the refresh token rotates. A new
 * refresh token is stored only when the response includes one. A failure
 * that may have reached the token server is not sent again. A failure
 * that proves the request never left the machine is temporary and keeps
 * the stored refresh token.
 */
import { AuthError } from '../errors.js';
import { classifyRefreshFetchFailure } from '../refresh-fetch.js';
import type { CredentialRecord } from '../types.js';
import type { RefreshResult, TokenRefresher } from '../token-manager.js';

export const GEMINI_OAUTH_PROFILE = 'gemini-oauth';
export const GEMINI_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const CODEX_CLI_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

export function geminiClientIdAllowed(clientId: string): boolean {
  if (!clientId || clientId === CODEX_CLI_CLIENT_ID || clientId === 'dynamic_agent_client') return false;
  if (clientId.startsWith('oaiapp_')) return false;
  return true;
}

export interface GeminiOAuthRefresherOptions {
  tokenUrl?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export class GeminiOAuthRefresher implements TokenRefresher {
  readonly refreshAheadMs = 5 * 60 * 1000;
  private readonly tokenUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(options: GeminiOAuthRefresherOptions = {}) {
    this.tokenUrl = options.tokenUrl ?? GEMINI_TOKEN_URL;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  async refresh(record: CredentialRecord, signal: AbortSignal): Promise<RefreshResult> {
    const value = record.value;
    if (value === null || value.kind !== 'oauth' || !value.refreshToken) {
      throw new AuthError('AUTH_CONFIG_INVALID', 'gemini oauth credential has no refresh token');
    }
    const clientId = value.googleClientId;
    const clientSecret = value.googleClientSecret;
    if (!clientId || !clientSecret || !geminiClientIdAllowed(clientId)) {
      throw new AuthError('AUTH_CONFIG_INVALID', 'gemini oauth credential has no user client');
    }
    if (record.providerProfile !== GEMINI_OAUTH_PROFILE) {
      throw new AuthError('AUTH_CONFIG_INVALID', 'gemini oauth refresher requires profile gemini-oauth');
    }
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: value.refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
    let res: Response;
    try {
      res = await this.fetchFn(this.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        redirect: 'error',
        signal,
      });
    } catch (err) {
      throw classifyRefreshFetchFailure(err, 'gemini oauth refresh request failed');
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'gemini oauth refresh response was not valid JSON');
    }
    if (res.status !== 200) throw classify(res.status);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'gemini oauth refresh response was not usable');
    }
    const recordBody = parsed as Record<string, unknown>;
    if (typeof recordBody.access_token !== 'string' || !recordBody.access_token) {
      throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'gemini oauth refresh returned no access token');
    }
    const result: RefreshResult = { accessToken: recordBody.access_token };
    if (typeof recordBody.refresh_token === 'string' && recordBody.refresh_token) result.refreshToken = recordBody.refresh_token;
    if (typeof recordBody.expires_in === 'number' && Number.isFinite(recordBody.expires_in) && recordBody.expires_in > 0) {
      result.expiresAt = new Date(this.now() + recordBody.expires_in * 1000).toISOString();
    }
    if (typeof recordBody.scope === 'string' && recordBody.scope.trim()) {
      result.scopes = recordBody.scope.split(/\s+/).filter(Boolean);
    }
    return result;
  }
}

function classify(status: number): AuthError {
  if (status === 400 || status === 401) return new AuthError('AUTH_RELOGIN_REQUIRED', 'gemini oauth refresh was rejected');
  if (status === 429 || status >= 500) return new AuthError('AUTH_TEMPORARY', 'gemini oauth refresh was not accepted');
  return new AuthError('AUTH_REFRESH_UNCERTAIN', 'gemini oauth refresh outcome uncertain');
}
