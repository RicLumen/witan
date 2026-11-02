import type { CredentialRecord } from '../types.js';
import type { RefreshResult, TokenRefresher } from '../token-manager.js';
export interface SiwcRefresherOptions {
    tokenUrl?: string;
    fetchFn?: typeof fetch;
    now?: () => number;
}
export declare class SiwcRefresher implements TokenRefresher {
    readonly refreshAheadMs: number;
    private readonly tokenUrl;
    private readonly fetchFn;
    private readonly now;
    constructor(options?: SiwcRefresherOptions);
    refresh(record: CredentialRecord, signal: AbortSignal): Promise<RefreshResult>;
}
