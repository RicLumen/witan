import type { CredentialRecord, CredentialRef, CredentialStorePort } from './types.js';
export type AuthScheme = 'none' | 'bearer' | 'x-api-key' | 'bearer-and-x-api-key';
/** Short-lived injection handle. Not serializable, never persisted. */
export interface AuthLease {
    credentialVersion: string;
    apply(headers: Record<string, string>): void;
}
export interface RefreshResult {
    accessToken: string;
    refreshToken?: string;
    idToken?: string;
    expiresAt?: string;
}
/** Profile-specific refresh. Throws AuthError with the Q3 taxonomy. */
export interface TokenRefresher {
    /** Refresh-ahead window for this profile; manager default when absent. */
    readonly refreshAheadMs?: number;
    refresh(record: CredentialRecord, signal: AbortSignal): Promise<RefreshResult>;
}
export interface TokenManagerOptions {
    refreshers?: Map<string, TokenRefresher> | Record<string, TokenRefresher>;
    /** Clock, injectable for tests. Defaults to Date.now. */
    now?: () => number;
    /** Default refresh-ahead window. Default 5 minutes. */
    refreshAheadMs?: number;
    /** Independent timeout for an issued refresh. Default 30 seconds. */
    refreshTimeoutMs?: number;
    /** Backoff after a temporary refresh failure. Default 60 seconds. */
    temporaryBackoffMs?: number;
}
export declare class TokenManager {
    private readonly store;
    private readonly refreshers;
    private readonly now;
    private readonly defaultAheadMs;
    private readonly refreshTimeoutMs;
    private readonly backoffMs;
    private readonly pending;
    private readonly inflight;
    constructor(store: CredentialStorePort, options?: TokenManagerOptions);
    /** Wait for detached refresh transactions to settle, up to timeoutMs. */
    shutdown(timeoutMs?: number): Promise<void>;
    /**
     * Issue a lease for one request. Caller cancellation only abandons the
     * wait: the transaction itself continues (a refresh, once issued, must
     * complete and persist even when every waiter leaves).
     */
    getLease(ref: CredentialRef, scheme: AuthScheme, opts?: {
        signal?: AbortSignal;
    }): Promise<AuthLease>;
    /**
     * Recover from a 401 for one request. A newer credential version wins
     * without spending the old refresh token; the same version forces
     * exactly one refresh. The caller (gateway) enforces the once-per-
     * request replay limit; this method never loops.
     */
    afterUnauthorized(ref: CredentialRef, rejectedCredentialVersion: string, scheme: AuthScheme, opts?: {
        signal?: AbortSignal;
    }): Promise<AuthLease>;
    private waitAbortably;
    /** Persist a remembered refresh result, or drop it if superseded. */
    private reconcilePending;
    /**
     * A record stuck in `refreshing` means a previous transaction crashed
     * after persisting its intent: the refresh outcome is unknown, the old
     * refresh token must never be spent again, and the credential needs a
     * fresh login. Tombstone it and refuse.
     */
    private recoverIfStale;
    private readyRecord;
    private leaseInTx;
    private recoverInTx;
    private needsRefresh;
    private refreshInTx;
    private persistRefreshFailure;
}
