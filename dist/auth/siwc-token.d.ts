/**
 * Token-response parsing for Sign in with ChatGPT.
 *
 * A successful response replaces access token, expiry, scopes, and the
 * rotating refresh token together. A body that omits the new refresh
 * token or the direct-use scope is not a success: the caller must not
 * send the old refresh token again.
 */
import { AuthError } from './errors.js';
export declare const SIWC_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export declare const SIWC_RESOURCE = "https://api.openai.com/v1";
export declare const SIWC_DIRECT_SCOPE = "chatgpt.tokens.use.direct";
export declare const SIWC_PROFILE = "openai-siwc";
export declare const ISSUED_CLIENT_RE: RegExp;
export interface SiwcTokenSet {
    accessToken: string;
    refreshToken: string;
    idToken?: string;
    expiresIn?: number;
    scopes: string[];
}
export declare function parseSiwcTokenResponse(body: unknown): SiwcTokenSet;
export declare function classifySiwcTokenHttp(status: number, body: unknown): AuthError;
