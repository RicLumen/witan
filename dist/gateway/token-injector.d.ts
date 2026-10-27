/**
 * Token-manager adapter for the forwarder's AuthInjector.
 *
 * Binds one credential ref + scheme; the forwarder never sees tokens,
 * only leases. The request's signal reaches the manager's wait-
 * abandonment (a cancelled caller stops waiting, the transaction
 * continues) and the upstream request's own abort. When the profile
 * declares identity headers, the wrapper injects the credential's
 * accountId into them — caller-supplied values were already stripped
 * by the forwarder, so the credential's identity always wins.
 */
import type { TokenManager, AuthScheme } from '../auth/token-manager.js';
import type { CredentialRef } from '../auth/types.js';
import type { AuthInjector } from './forwarder.js';
export declare function managerToInjector(manager: TokenManager, ref: CredentialRef, scheme: AuthScheme, identityHeaders?: readonly string[]): AuthInjector;
