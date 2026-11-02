import type { CredentialRecord } from '../types.js';
import type { RefreshResult, TokenRefresher } from '../token-manager.js';
export declare const GEMINI_OAUTH_PROFILE = "gemini-oauth";
export declare const GEMINI_TOKEN_URL = "https://oauth2.googleapis.com/token";
export declare function geminiClientIdAllowed(clientId: string): boolean;
export interface GeminiOAuthRefresherOptions {
    tokenUrl?: string;
    fetchFn?: typeof fetch;
    now?: () => number;
}
export declare class GeminiOAuthRefresher implements TokenRefresher {
    readonly refreshAheadMs: number;
    private readonly tokenUrl;
    private readonly fetchFn;
    private readonly now;
    constructor(options?: GeminiOAuthRefresherOptions);
    refresh(record: CredentialRecord, signal: AbortSignal): Promise<RefreshResult>;
}
