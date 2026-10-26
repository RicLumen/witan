/**
 * Four-state auth resolution (S3 consult verdict, Q7).
 *
 * Load-time only: `configured` means the declaration's structure matches
 * local capability (known profile, agreeing wire protocol, supported
 * scheme, existing credential reference) — it does NOT promise the
 * credential is usable right now. Admission re-checks currency at call
 * time (see admission.ts); a load-time "verified" boolean must never be
 * reused after credentials change.
 *
 * States:
 * - no-auth: explicit `mode: none` declaration. Only this means "no
 *   credential". An empty key, a fake key or an unset field never does.
 * - configured: scheme + credential reference, structurally sound.
 * - unknown: the connection names no auth_ref at all.
 * - invalid: the declaration is missing (missing-ref), names an
 *   unsupported method (unsupported-method), or is otherwise malformed
 *   (invalid-declaration: unknown profile, wire mismatch).
 * A magpie connection's credential ref points at the client secret for
 * reaching magpie only; upstream subscription tokens are never imported,
 * read or refreshed here.
 */
import type { AuthScheme } from '../auth/token-manager.js';
import type { AuthDeclaration, ConnectionConfig } from '../config/types.js';
export type ResolvedAuth = {
    state: 'no-auth';
} | {
    state: 'configured';
    scheme: AuthScheme;
    credentialRef: {
        store: 'witan';
        id: string;
    };
} | {
    state: 'unknown';
} | {
    state: 'invalid';
    reason: 'missing-ref' | 'unsupported-method' | 'invalid-declaration';
};
export interface ResolvedConnection {
    name: string;
    endpoint: string;
    wireProtocol: string;
    routeProfile: string;
    auth: ResolvedAuth;
}
export interface ResolverOptions {
    /** Existence check only; must not return secrets. */
    credentialExists: (ref: {
        store: string;
        id: string;
    }) => boolean;
}
export declare function resolveConnection(name: string, conn: ConnectionConfig, authDeclarations: Record<string, AuthDeclaration> | undefined, opts: ResolverOptions): ResolvedConnection;
export declare function resolveAllConnections(connections: Record<string, ConnectionConfig> | undefined, authDeclarations: Record<string, AuthDeclaration> | undefined, opts: ResolverOptions): ResolvedConnection[];
