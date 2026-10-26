/**
 * Credential record types (S3 native auth foundation).
 *
 * Design (S3 consult verdict, Q2): one record per credential, stored as
 * its own file under the auth root; config, checkpoints and ledgers only
 * ever carry the opaque CredentialRef, never the value. `revision`
 * increments on every persisted state commit; `credentialVersion` is
 * caller-managed and changes only when the credential itself changes
 * (import, refresh, re-import) — the store never invents a new version
 * on its own, so a version change always means the secret changed.
 */
export interface CredentialRef {
    store: 'witan';
    /** Random opaque id. Contains no account, path or token material. */
    id: string;
}
export type CredentialState = 'ready' | 'refreshing' | 'reauth-required' | 'signed-out';
export type CredentialValue = {
    kind: 'api-key';
    apiKey: string;
} | {
    kind: 'oauth';
    accessToken: string;
    refreshToken?: string;
    idToken?: string;
    accountId?: string;
    expiresAt?: string;
    lastRefresh?: string;
} | null;
export interface CredentialRecord {
    schemaVersion: 1;
    /** Increments on every persisted state commit. */
    revision: number;
    /** Changes only when the credential itself changes. */
    credentialVersion: string;
    providerProfile: string;
    state: CredentialState;
    refreshAttempt?: {
        id: string;
        startedAt: string;
    };
    retryAfter?: string;
    value: CredentialValue;
}
/** Non-secret view of a credential, safe for config/admission layers. */
export interface CredentialMetadata {
    id: string;
    providerProfile: string;
    state: CredentialState;
    credentialVersion: string;
    revision: number;
    expiresAt?: string;
    hasRefreshToken: boolean;
    lastRefresh?: string;
    retryAfter?: string;
}
