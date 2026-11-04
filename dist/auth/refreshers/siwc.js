/**
 * Sign in with ChatGPT refresh.
 *
 * Posts a form-encoded refresh_token grant to the official token
 * endpoint with the issued oaiapp_ client id. Never the Codex CLI
 * client id, and never ~/.codex/auth.json. A success returns a new
 * refresh token and the granted scopes; the token manager replaces
 * the stored set. A failure that may have reached the token server
 * does not retry the old refresh token. A failure that proves the
 * request never left the machine is temporary and keeps it.
 */
import { AuthError } from '../errors.js';
import { classifyRefreshFetchFailure } from '../refresh-fetch.js';
import { classifySiwcTokenHttp, ISSUED_CLIENT_RE, parseSiwcTokenResponse, SIWC_RESOURCE, SIWC_TOKEN_URL } from '../siwc-token.js';
export class SiwcRefresher {
    refreshAheadMs = 5 * 60 * 1000;
    tokenUrl;
    fetchFn;
    now;
    constructor(options = {}) {
        this.tokenUrl = options.tokenUrl ?? SIWC_TOKEN_URL;
        this.fetchFn = options.fetchFn ?? globalThis.fetch;
        this.now = options.now ?? Date.now;
    }
    async refresh(record, signal) {
        const value = record.value;
        if (value === null || value.kind !== 'oauth' || !value.refreshToken) {
            throw new AuthError('AUTH_CONFIG_INVALID', 'siwc credential has no refresh token');
        }
        if (!record.clientId || !ISSUED_CLIENT_RE.test(record.clientId)) {
            throw new AuthError('AUTH_CONFIG_INVALID', 'siwc credential has no issued client id');
        }
        const body = new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: record.clientId,
            refresh_token: value.refreshToken,
            resource: SIWC_RESOURCE,
        });
        let res;
        try {
            res = await this.fetchFn(this.tokenUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body,
                redirect: 'error',
                signal,
            });
        }
        catch (err) {
            throw classifyRefreshFetchFailure(err, 'siwc refresh request failed');
        }
        let parsed;
        try {
            parsed = await res.json();
        }
        catch {
            throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'siwc refresh response was not valid JSON');
        }
        if (res.status !== 200)
            throw classifySiwcTokenHttp(res.status, parsed);
        let tokens;
        try {
            tokens = parseSiwcTokenResponse(parsed);
        }
        catch (err) {
            if (err instanceof AuthError)
                throw err;
            throw new AuthError('AUTH_REFRESH_UNCERTAIN', 'siwc refresh response was not usable');
        }
        const result = {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            scopes: tokens.scopes,
        };
        if (tokens.idToken)
            result.idToken = tokens.idToken;
        if (tokens.expiresIn !== undefined)
            result.expiresAt = new Date(this.now() + tokens.expiresIn * 1000).toISOString();
        return result;
    }
}
