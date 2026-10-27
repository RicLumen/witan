/**
 * Admission-time connection checks (S3 consult verdict, Q7).
 *
 * Load-time resolution goes stale the moment a credential is removed,
 * revoked or re-imported, so admission re-checks currency on every use
 * and resume re-checks the frozen binding. `refreshing` counts as
 * admissible: a refresh transaction is in flight and the token manager
 * serializes the caller behind it instead of failing the call.
 */
import type { CredentialMetadata } from '../auth/types.js';
import type { ResolvedConnection } from './auth-resolver.js';
export interface FrozenConnectionBinding {
    name: string;
    endpoint: string;
    wireProtocol: string;
    routeProfile: string;
    /** 'none' for frozen no-auth connections (with credentialId ''). */
    scheme: string;
    /** '' for frozen no-auth connections. */
    credentialId: string;
}
export declare function checkConnectionAdmissible(resolved: ResolvedConnection, metadata: (ref: {
    store: string;
    id: string;
}) => CredentialMetadata | undefined): {
    admissible: boolean;
    reason?: string;
};
/** Resume must re-resolve and compare; it must never silently switch endpoints. */
export declare function checkFrozenBinding(frozen: FrozenConnectionBinding, current: ResolvedConnection): {
    ok: boolean;
    reason?: string;
};
