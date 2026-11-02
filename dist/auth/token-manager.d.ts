import type { CredentialRecord, CredentialRef, CredentialStorePort } from './types.js';
export type AuthScheme = 'none' | 'bearer' | 'x-api-key' | 'bearer-and-x-api-key';
/** Short-lived injection handle. Not serializable, never persisted. */
export interface AuthLease {
    credentialVersion: string;
    /** Non-secret account identity, when the credential carries one. */
    accountId?: string;
    apply(headers: Record<string, string>): void;
}
export interface RefreshResult {
    accessToken: string;
    refreshToken?: string;
    idToken?: string;
    expiresAt?: string;
    /** Present when the refresher replaced the granted scope list. */
    scopes?: string[];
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
    /**
     * How long a config-error refresh failure blocks further refresh
     * attempts for the same credential version (round-1 fix P1-4). This
     * is time-boxed loop suppression, NOT an until-fixed guarantee: the
     * block is in-memory per process and expires after this window, so
     * a later attempt re-sends (and re-blocks on failure) even if the
     * config is still broken. A fixed config takes effect sooner on
     * restart or re-import (new version clears the block).
     * Default 1 hour.
     */
    configBlockMs?: number;
}
export declare class TokenManager {
    private readonly store;
    private readonly refreshers;
    private readonly now;
    private readonly defaultAheadMs;
    private readonly refreshTimeoutMs;
    private readonly backoffMs;
    private readonly configBlockMs;
    private readonly pending;
    private readonly inflight;
    /** `${refId}:${credentialVersion}` → blocked-until (credential time). */
    private readonly configBlocked;
    /** ref.id → last credentialVersion this manager delivered (durability gate). */
    private readonly deliveredVersions;
    constructor(store: CredentialStorePort, options?: TokenManagerOptions);
    /**
     * Wait for detached refresh transactions to settle, up to timeoutMs
     * of REAL wall-clock time. The injected credential clock must never
     * drive this bound: a fixed test clock made the old loop wait forever
     * (round-1 fix P2). After the bound the caller returns; detached work
     * continues in the background.
     */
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
    /**
     * Deliver a lease only after the credentials directory is synced for
     * a version this manager has not delivered before (round-2 fix:
     * cross-instance durability). Another writer's rename may have landed
     * without its dir fsync; delivering that version without syncing
     * would break "persisted before delivered" for readers that never
     * held the pending result. A failed sync refuses delivery without
     * recording the version, so a later retry syncs again.
     */
    private deliverLease;
    private waitAbortably;
    /**
     * Persist a remembered refresh result, or drop it if superseded.
     * A superseding disk version is deliverable only after a durability
     * sync of the credentials directory: another writer's rename may have
     * landed without its dir fsync, and delivering that version without
     * syncing would break "persisted before delivered" (round-1 fix P1-2).
     * A failed sync keeps the pending result for a later retry.
     */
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
