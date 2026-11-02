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
    /** Granted scopes from the token response. Absent on imported CLI sessions. */
    scopes?: string[];
    email?: string;
    /**
     * The user's own Google OAuth client id. Not the SIWC `clientId`
     * on the record, and not a borrowed gemini-cli / agy client id.
     */
    googleClientId?: string;
    /** Desktop client secret for that same client. A secret; wiped with the value. */
    googleClientSecret?: string;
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
    /** Stable reason code for a reauth-required state (e.g. refresh_token_rejected, refresh_outcome_unknown). */
    reauthReason?: string;
    /**
     * Issued Sign in with ChatGPT client id (`oaiapp_…`). Not a secret.
     * Kept when the secret value is tombstoned so a later sign-in reuses it.
     */
    clientId?: string;
    /** Validated ID-token subject. Not a secret. Kept across local logout. */
    subject?: string;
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
    reauthReason?: string;
}
/**
 * One transaction over a credential record. The record copy is mutable;
 * `commit()` persists the current copy immediately (revision-bumped) so
 * a refresh intent can be durable before the network call is sent. The
 * store also commits on transaction end if the copy changed since the
 * last commit. `revision` is store-owned: commit() overrides it.
 */
export interface CredentialTransaction {
    record: CredentialRecord;
    commit(): Promise<void>;
    /**
     * Fires when the credential lock is lost mid-transaction (round-3
     * fix). Test doubles omit it; the refresh path then uses its plain
     * timeout signal. The real store always sets it.
     */
    lockSignal?: AbortSignal;
}
/** Minimal store surface the token manager needs (real or test double). */
export interface CredentialStorePort {
    load(ref: CredentialRef): CredentialRecord | undefined;
    withExclusive<T>(ref: CredentialRef, op: (tx: CredentialTransaction) => Promise<T>): Promise<T>;
    /** Durability-sync the credentials directory (see CredentialStore). */
    syncCredentialsDir(): void;
}
