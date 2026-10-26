import { CredentialStore } from './credential-store.js';
import type { CredentialMetadata, CredentialRecord, CredentialRef } from './types.js';
export declare function resolveAuthDir(env?: NodeJS.ProcessEnv): string;
export declare function sharedSessionNote(sourcePath?: string): string;
export interface ImportResult {
    ref: CredentialRef;
    record: CredentialRecord;
    note: string;
}
export declare function importCredential(store: CredentialStore, format: 'codex-auth-json' | 'witan-oauth-v1', filePath: string): ImportResult;
export declare function addApiKey(store: CredentialStore, providerProfile: string, apiKey: string): {
    ref: CredentialRef;
    record: CredentialRecord;
};
export declare function statusCredential(store: CredentialStore, id: string): CredentialMetadata;
export declare function listCredentials(store: CredentialStore): {
    credentials: CredentialMetadata[];
    broken: string[];
};
/**
 * Local logout: waits for any in-flight refresh behind the same lock,
 * then atomically writes a secret-free tombstone with a new version.
 * A later refresh cannot resurrect the session: the version changed,
 * and any remembered pending result is dropped on version mismatch.
 * This is local logout only; remote revocation needs a profile-defined
 * revocation endpoint and is not claimed here.
 */
export declare function logoutCredential(store: CredentialStore, id: string): Promise<CredentialMetadata>;
