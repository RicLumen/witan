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
import { getProfile } from '../gateway/profiles.js';

export type ResolvedAuth =
  | { state: 'no-auth' }
  | { state: 'configured'; scheme: AuthScheme; credentialRef: { store: 'witan'; id: string } }
  | { state: 'unknown' }
  | { state: 'invalid'; reason: 'missing-ref' | 'unsupported-method' | 'invalid-declaration' };

export interface ResolvedConnection {
  name: string;
  endpoint: string;
  wireProtocol: string;
  routeProfile: string;
  auth: ResolvedAuth;
}

export interface ResolverOptions {
  /** Existence check only; must not return secrets. */
  credentialExists: (ref: { store: string; id: string }) => boolean;
}

export function resolveConnection(
  name: string,
  conn: ConnectionConfig,
  authDeclarations: Record<string, AuthDeclaration> | undefined,
  opts: ResolverOptions
): ResolvedConnection {
  const base = { name, endpoint: conn.endpoint, wireProtocol: conn.wire_protocol, routeProfile: conn.route_profile };
  let profile;
  try {
    profile = getProfile(conn.route_profile);
  } catch {
    return { ...base, auth: { state: 'invalid', reason: 'invalid-declaration' } };
  }
  if (profile.wireProtocol !== conn.wire_protocol) {
    return { ...base, auth: { state: 'invalid', reason: 'invalid-declaration' } };
  }
  if (conn.auth_ref === undefined) {
    return { ...base, auth: { state: 'unknown' } };
  }
  const decl = authDeclarations?.[conn.auth_ref];
  if (decl === undefined) {
    return { ...base, auth: { state: 'invalid', reason: 'missing-ref' } };
  }
  if (decl.mode === 'unknown') {
    return { ...base, auth: { state: 'unknown' } };
  }
  if (decl.mode === 'none') {
    return { ...base, auth: { state: 'no-auth' } };
  }
  const scheme = decl.scheme as AuthScheme;
  if (!profile.authSchemes.includes(scheme)) {
    return { ...base, auth: { state: 'invalid', reason: 'unsupported-method' } };
  }
  if (decl.credential_ref === undefined) {
    return { ...base, auth: { state: 'invalid', reason: 'invalid-declaration' } };
  }
  if (!opts.credentialExists(decl.credential_ref)) {
    return { ...base, auth: { state: 'invalid', reason: 'missing-ref' } };
  }
  return { ...base, auth: { state: 'configured', scheme, credentialRef: decl.credential_ref } };
}

export function resolveAllConnections(
  connections: Record<string, ConnectionConfig> | undefined,
  authDeclarations: Record<string, AuthDeclaration> | undefined,
  opts: ResolverOptions
): ResolvedConnection[] {
  if (connections === undefined) return [];
  return Object.entries(connections).map(([name, conn]) => resolveConnection(name, conn, authDeclarations, opts));
}
