import type { IdTokenClaims } from './jwt.js';
import type { CredentialRecord, CredentialRef } from './types.js';
export declare const SIWC_AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
export declare const SIWC_ISSUER = "https://auth.openai.com";
export declare const SIWC_JWKS_URL = "https://auth.openai.com/.well-known/jwks.json";
export declare const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export declare const AGENT_NAME_HINT = "witan";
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
/** Stable urn:uuid host id. Created once per auth dir, then reused. */
export declare function loadOrCreateHostId(authDir: string): string;
export declare function signInWithChatGpt(options: SignInOptions): Promise<SignInResult>;
