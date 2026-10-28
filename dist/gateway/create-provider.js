import { createProvider as factoryCreate } from '../providers/factory.js';
import { resolveAuthDir } from '../auth/commands.js';
import { buildGatewayContext } from './context.js';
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
export function gatewayCreateProvider(config, sharedCache) {
    const connections = config.connections;
    if (connections === undefined || Object.keys(connections).length === 0)
        return undefined;
    let store;
    let manager;
    if (sharedCache !== undefined) {
        const dir = resolveAuthDir();
        let shared = sharedCache.get(dir);
        if (shared === undefined) {
            const ctx = buildGatewayContext(config);
            // Unreachable when connections are non-empty (buildGatewayContext
            // returns undefined only for connection-less configs), but keep
            // the guard instead of asserting.
            if (ctx === undefined)
                return undefined;
            shared = { store: ctx.store, manager: ctx.manager };
            sharedCache.set(dir, shared);
        }
        ({ store, manager } = shared);
    }
    else {
        const ctx = buildGatewayContext(config);
        if (ctx === undefined)
            return undefined;
        ({ store, manager } = ctx);
    }
    const ctx = { connections, auth: config.auth ?? {}, store, manager };
    return (id, cfg, requestedEffort) => factoryCreate(id, cfg, requestedEffort, ctx);
}
