import type { CredentialRecord } from '../types.js';
import type { RefreshResult, TokenRefresher } from '../token-manager.js';
export interface CodexRefresherOptions {
    tokenUrl?: string;
    clientId?: string;
    fetchFn?: typeof fetch;
}
export declare class CodexRefresher implements TokenRefresher {
    readonly refreshAheadMs: number;
    private readonly tokenUrl;
    private readonly clientId;
    private readonly fetchFn;
    constructor(options?: CodexRefresherOptions);
    refresh(record: CredentialRecord, signal: AbortSignal): Promise<RefreshResult>;
}
