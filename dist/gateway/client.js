/**
 * In-process entry for the forwarding core, used by native API
 * transports. Unlike the HTTP entry, the caller hands over a buffered
 * body, so the forwarder can regenerate it for a conditional 401 replay.
 */
import { createForwarder } from './forwarder.js';
export function createGatewayClient(options) {
    const forward = createForwarder(options);
    return {
        send: (req) => forward({
            method: req.method,
            path: req.path,
            headers: req.headers ?? {},
            body: req.body ?? null,
            bodyFactory: req.body ? () => req.body : undefined,
            signal: req.signal,
        }),
    };
}
