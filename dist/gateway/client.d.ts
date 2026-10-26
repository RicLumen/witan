/**
 * In-process entry for the forwarding core, used by native API
 * transports. Unlike the HTTP entry, the caller hands over a buffered
 * body, so the forwarder can regenerate it for a conditional 401 replay.
 */
import { type ForwarderOptions, type GatewayResponse } from './forwarder.js';
export interface GatewayClient {
    send(req: {
        method: string;
        path: string;
        headers?: Record<string, string>;
        body?: Buffer;
        signal?: AbortSignal;
    }): Promise<GatewayResponse>;
}
export declare function createGatewayClient(options: ForwarderOptions): GatewayClient;
