import type { CredentialMetadata, CredentialRecord, CredentialRef, CredentialTransaction, CredentialValue } from './types.js';
/** Strict shape validation (allowlist). Unknown keys are rejected. */
export declare function validateCredentialRecord(v: unknown): CredentialRecord;
export interface CredentialStoreOptions {
    /** File-lock wait before AUTH_BUSY. Default 10000ms. */
    lockTimeoutMs?: number;
    /** Commit-ack wait before the holder is killed. Default 10000ms. */
    commitTimeoutMs?: number;
    /**
     * Platform used for the POSIX mode assertion. Defaults to
     * process.platform. Tests inject this; production does not.
     */
    platform?: NodeJS.Platform;
}
export declare class CredentialStore {
    private readonly credentialsDir;
    private readonly locks;
    private readonly platform;
    /**
     * @param rootDir Host-configured absolute auth root (e.g.
     *   ~/.witan/auth). Never derived from participant or model input.
     */
    constructor(rootDir: string, options?: CredentialStoreOptions);
    /**
     * Durability-sync the credentials directory. Used by the token
     * manager's pending reconciliation: a record version that appeared on
     * disk via another writer's rename is deliverable only once this
     * directory's fsync succeeds — a rename whose dir fsync failed is not
     * yet a durable commit, and delivering it would break the
     * "persisted before delivered" rule (round-1 fix P1-2).
     */
    syncCredentialsDir(): void;
    private pathFor;
    private readValidated;
    /** Create a new credential. Returns its ref and stored record. */
    create(providerProfile: string, value: Exclude<CredentialValue, null>, registration?: {
        clientId?: string;
        subject?: string;
    }): {
        ref: CredentialRef;
        record: CredentialRecord;
    };
    /** Auth-module-internal full read. Returns undefined when absent. */
    load(ref: CredentialRef): CredentialRecord | undefined;
    /**
     * List all stored credentials (metadata only). Files that fail to
     * read or validate are reported as broken ids rather than hiding the
     * rest of the listing behind one corrupt file.
     */
    list(): {
        credentials: CredentialMetadata[];
        broken: string[];
    };
    /** Non-secret metadata for config/admission layers. Throws when absent. */
    inspect(ref: CredentialRef): CredentialMetadata;
    /**
     * Run `op` inside the credential's exclusive transaction: the record
     * is re-read under the lock, `op` mutates the copy, and a changed
     * record is validated, revision-bumped and atomically committed. An
     * unchanged record is not rewritten; a throwing `op` writes nothing
     * except what `tx.commit()` already persisted (a refresh intent or a
     * failure tombstone must survive even when `op` then throws).
     * `credentialVersion` is caller-managed: the store bumps only
     * `revision`, so a version change always means the caller changed the
     * secret itself.
     */
    withExclusive<T>(ref: CredentialRef, op: (tx: CredentialTransaction) => Promise<T>): Promise<T>;
}
