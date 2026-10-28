import type { WitanConfig, ParticipantConfig } from '../config/types.js';
import { createProvider as factoryCreate } from '../providers/factory.js';
import type { AIProvider } from '../providers/types.js';
import type { CredentialStorePort } from '../auth/types.js';
import type { TokenManager } from '../auth/token-manager.js';
import { resolveAuthDir } from '../auth/commands.js';
import { buildGatewayContext, type GatewayContext } from './context.js';

/**
 * Host-level credential lifecycle state (S3 round-1 P2): the store +
 * TokenManager pair. TokenManager state (in-flight refreshes, pending
 * results, config-block windows, delivered versions) is keyed by
 * credential, never by run — so one pair per auth dir can (and, in a
 * long-lived host like the MCP server, must) serve every job. Separate
 * managers would each hold their own pending result: a refresh that
 * succeeds upstream but fails to persist would be visible to its own
 * manager only, while another manager would judge the on-disk
 * `refreshing` record as refresh-unknown and demand re-login,
 * discarding a recoverable result.
 */
export interface GatewaySharedState {
  store: CredentialStorePort;
  manager: TokenManager;
}

/**
 * Native gateway production wiring (S3), shared by the CLI deliberate
 * paths and the MCP JobManager: when the config declares connections,
 * return a factory closure bound to a gateway context, so gateway
 * participants resolve credentials from the host-side store. Undefined
 * when no connections are declared — the default factory path is then
 * untouched, and building one has no side effects (no store is
 * created for a connection-less config).
 *
 * The closure forwards the loader-saved original reasoning_effort
 * (resolveParticipants' third argument) to the factory: dropping it
 * would make a load-time-stripped invalid value report as unset
 * instead of requested in the effort diagnostics.
 *
 * When sharedCache is given (the MCP JobManager passes its own), the
 * store + manager are reused per auth dir across jobs, while the
 * connections + auth declarations are always rebound from the current
 * run's config — a config change takes effect on the next run, but
 * credential lifecycle state keeps its host-level lifetime. Without a
 * cache (the CLI paths), each call builds a fresh pair, as before.
 */
export function gatewayCreateProvider(
  config: WitanConfig,
  sharedCache?: Map<string, GatewaySharedState>,
): ((id: string, cfg: ParticipantConfig, requestedEffort?: string) => AIProvider) | undefined {
  const connections = config.connections;
  if (connections === undefined || Object.keys(connections).length === 0) return undefined;
  let store: CredentialStorePort;
  let manager: TokenManager;
  if (sharedCache !== undefined) {
    const dir = resolveAuthDir();
    let shared = sharedCache.get(dir);
    if (shared === undefined) {
      const ctx = buildGatewayContext(config);
      // Unreachable when connections are non-empty (buildGatewayContext
      // returns undefined only for connection-less configs), but keep
      // the guard instead of asserting.
      if (ctx === undefined) return undefined;
      shared = { store: ctx.store, manager: ctx.manager };
      sharedCache.set(dir, shared);
    }
    ({ store, manager } = shared);
  } else {
    const ctx = buildGatewayContext(config);
    if (ctx === undefined) return undefined;
    ({ store, manager } = ctx);
  }
  const ctx: GatewayContext = { connections, auth: config.auth ?? {}, store, manager };
  return (id: string, cfg: ParticipantConfig, requestedEffort?: string) =>
    factoryCreate(id, cfg, requestedEffort, ctx);
}
