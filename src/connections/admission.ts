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

export function checkConnectionAdmissible(
  resolved: ResolvedConnection,
  metadata: (ref: { store: string; id: string }) => CredentialMetadata | undefined
): { admissible: boolean; reason?: string } {
  if (resolved.auth.state === 'no-auth') return { admissible: true };
  if (resolved.auth.state !== 'configured') {
    return { admissible: false, reason: `auth state ${resolved.auth.state}` };
  }
  const meta = metadata(resolved.auth.credentialRef);
  if (meta === undefined) return { admissible: false, reason: 'credential missing' };
  if (meta.state === 'ready' || meta.state === 'refreshing') return { admissible: true };
  const state = `credential state ${meta.state}`;
  return {
    admissible: false,
    reason: meta.reauthReason ? `${state} (${meta.reauthReason})` : state,
  };
}

/** Resume must re-resolve and compare; it must never silently switch endpoints. */
export function checkFrozenBinding(
  frozen: FrozenConnectionBinding,
  current: ResolvedConnection
): { ok: boolean; reason?: string } {
  const mismatches: string[] = [];
  if (frozen.endpoint !== current.endpoint) mismatches.push('endpoint');
  if (frozen.wireProtocol !== current.wireProtocol) mismatches.push('wire_protocol');
  if (frozen.routeProfile !== current.routeProfile) mismatches.push('route_profile');
  if (current.auth.state === 'no-auth') {
    // An unchanged no-auth connection is admissible: there is no
    // credential to compare, only the endpoint/profile identity.
    if (frozen.scheme !== 'none') mismatches.push('scheme');
    if (frozen.credentialId !== '') mismatches.push('credential');
    if (mismatches.length > 0) return { ok: false, reason: `frozen binding changed: ${mismatches.join(', ')}` };
    return { ok: true };
  }
  if (current.auth.state !== 'configured') {
    return { ok: false, reason: 'connection no longer has a configured credential' };
  }
  if (frozen.scheme !== current.auth.scheme) mismatches.push('scheme');
  if (frozen.credentialId !== current.auth.credentialRef.id) mismatches.push('credential');
  if (mismatches.length > 0) return { ok: false, reason: `frozen binding changed: ${mismatches.join(', ')}` };
  return { ok: true };
}
