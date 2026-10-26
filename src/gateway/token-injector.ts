/**
 * Token-manager adapter for the forwarder's AuthInjector.
 *
 * Binds one credential ref + scheme; the forwarder never sees tokens,
 * only leases. The request's signal reaches the manager's wait-
 * abandonment (a cancelled caller stops waiting, the transaction
 * continues) and the upstream request's own abort.
 */
import type { TokenManager, AuthLease, AuthScheme } from '../auth/token-manager.js';
import type { CredentialRef } from '../auth/types.js';
import type { AuthInjector } from './forwarder.js';

export function managerToInjector(
  manager: TokenManager,
  ref: CredentialRef,
  scheme: AuthScheme
): AuthInjector {
  return {
    acquire: (signal: AbortSignal): Promise<AuthLease> => manager.getLease(ref, scheme, { signal }),
    afterUnauthorized: (rejected: AuthLease, signal: AbortSignal): Promise<AuthLease> =>
      manager.afterUnauthorized(ref, rejected.credentialVersion, scheme, { signal }),
  };
}
