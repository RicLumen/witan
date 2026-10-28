import { createProvider as factoryCreate } from '../providers/factory.js';
import { buildGatewayContext } from './context.js';
/**
 * Native gateway production wiring (S3), shared by the CLI deliberate
 * paths and the MCP JobManager: when the config declares connections,
 * return a factory closure bound to a gateway context, so gateway
 * participants resolve credentials from the host-side store. Undefined
 * when no connections are declared — the default factory path is then
 * untouched, and building one has no side effects (no store is
 * created for a connection-less config).
 */
export function gatewayCreateProvider(config) {
    const ctx = buildGatewayContext(config);
    if (!ctx)
        return undefined;
    return (id, cfg) => factoryCreate(id, cfg, undefined, ctx);
}
