/**
 * Token-response parsing for Sign in with ChatGPT.
 *
 * A successful response replaces access token, expiry, scopes, and the
 * rotating refresh token together. A body that omits the new refresh
 * token or the direct-use scope is not a success: the caller must not
 * send the old refresh token again.
 */
import { AuthError } from './errors.js';

export const SIWC_TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
export const SIWC_RESOURCE = 'https://api.openai.com/v1';
export const SIWC_DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
export const SIWC_PROFILE = 'openai-siwc';
export const ISSUED_CLIENT_RE = /^oaiapp_[A-Za-z0-9_-]+$/;

export interface SiwcTokenSet {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  expiresIn?: number;
  scopes: string[];
}

export function parseSiwcTokenResponse(body: unknown): SiwcTokenSet {
  const parsed = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof parsed.access_token !== 'string' || !parsed.access_token) {
    throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'siwc token response has no access token');
  }
  if (typeof parsed.refresh_token !== 'string' || !parsed.refresh_token) {
    throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'siwc token response has no refresh token');
  }
  const scopeText = typeof parsed.scope === 'string' ? parsed.scope : '';
  const scopes = scopeText.split(/\s+/).filter(Boolean);
  if (!scopes.includes(SIWC_DIRECT_SCOPE)) {
    throw new AuthError('AUTH_RELOGIN_REQUIRED', 'siwc token response is missing chatgpt.tokens.use.direct');
  }
  const result: SiwcTokenSet = {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token,
    scopes,
  };
  if (typeof parsed.id_token === 'string' && parsed.id_token) result.idToken = parsed.id_token;
  if (typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0) {
    result.expiresIn = parsed.expires_in;
  }
  return result;
}

export function classifySiwcTokenHttp(status: number, body: unknown): AuthError {
  const parsed = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const code = typeof parsed.error === 'string' ? parsed.error : '';
  if (code === 'invalid_grant' || code.includes('reused')) {
    return new AuthError('AUTH_RELOGIN_REQUIRED', 'siwc refresh token rejected');
  }
  if (code === 'invalid_client') {
    return new AuthError('AUTH_CONFIG_INVALID', 'siwc client configuration rejected');
  }
  if (status >= 500) return new AuthError('AUTH_REFRESH_UNCERTAIN', 'siwc token server error');
  return new AuthError('AUTH_REFRESH_UNCERTAIN', 'siwc token request ambiguously rejected');
}
