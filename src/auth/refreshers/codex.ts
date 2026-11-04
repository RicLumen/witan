/**
 * Codex (ChatGPT OAuth) token refresher.
 *
 * Reference: magpie's codexRefresh (internal/provider/account.go) — POST
 * the token endpoint with the CLI's own public OAuth client id, grant
 * `refresh_token`, and scope `openid profile email`; OpenAI rotates the
 * refresh token per answer, so a fresh one replaces the old only when
 * present. Error mapping follows the S3 failure taxonomy: invalid_grant
 * / reused token → re-login; a fetch failure that proves the request
 * never reached the token server → temporary (the refresh token is
 * unchanged); timeouts and disconnects after send, bad bodies, unknown
 * 5xx and unknown 4xx → outcome uncertain (never re-spend the old
 * token — an unrecognized rejection is not evidence the token survived);
 * invalid_client and other client/profile errors → config invalid.
 */
import { AuthError } from '../errors.js';
import { classifyRefreshFetchFailure } from '../refresh-fetch.js';
import type { CredentialRecord } from '../types.js';
import type { RefreshResult, TokenRefresher } from '../token-manager.js';

export interface CodexRefresherOptions {
  tokenUrl?: string;
  clientId?: string;
  fetchFn?: typeof fetch;
}

export class CodexRefresher implements TokenRefresher {
  readonly refreshAheadMs = 5 * 60 * 1000;
  private readonly tokenUrl: string;
  private readonly clientId: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: CodexRefresherOptions = {}) {
    this.tokenUrl = options.tokenUrl ?? 'https://auth.openai.com/oauth/token';
    this.clientId = options.clientId ?? 'app_EMoamEEZ73f0CkXaXp7hrann';
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  async refresh(record: CredentialRecord, signal: AbortSignal): Promise<RefreshResult> {
    const value = record.value;
    if (value === null || value.kind !== 'oauth' || !value.refreshToken) {
      throw new AuthError('AUTH_CONFIG_INVALID', 'codex credential has no refresh token');
    }
    let res: Response;
    try {
      res = await this.fetchFn(this.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: this.clientId,
          grant_type: 'refresh_token',
          refresh_token: value.refreshToken,
          scope: 'openid profile email',
        }),
        signal,
      });
    } catch (err) {
      throw classifyRefreshFetchFailure(err, 'codex refresh request failed');
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'codex refresh response was not valid JSON');
    }
    const parsed = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    if (res.status !== 200) {
      const code = typeof parsed.error === 'string' ? parsed.error : '';
      if (code === 'invalid_grant' || code.includes('reused')) {
        throw new AuthError('AUTH_RELOGIN_REQUIRED', 'codex refresh token rejected');
      }
      if (res.status >= 500) {
        throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'codex refresh server error');
      }
      if (code === 'invalid_client') {
        throw new AuthError('AUTH_CONFIG_INVALID', 'codex client configuration rejected');
      }
      // Unknown 4xx: not evidence the refresh token survived, so never
      // retry it (round-1 fix P1-4). Fail closed as uncertain.
      throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'codex refresh ambiguously rejected');
    }
    if (typeof parsed.access_token !== 'string' || !parsed.access_token) {
      throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'codex refresh returned no access token');
    }
    const result: RefreshResult = { accessToken: parsed.access_token };
    if (typeof parsed.refresh_token === 'string' && parsed.refresh_token) result.refreshToken = parsed.refresh_token;
    if (typeof parsed.id_token === 'string' && parsed.id_token) result.idToken = parsed.id_token;
    if (typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0) {
      result.expiresAt = new Date(Date.now() + parsed.expires_in * 1000).toISOString();
    }
    return result;
  }
}
