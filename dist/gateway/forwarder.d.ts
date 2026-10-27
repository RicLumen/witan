import type { Readable } from 'node:stream';
import type { AuthLease } from '../auth/token-manager.js';
import { type HeaderMap } from './headers.js';
import type { CompiledRouteTable } from './routes.js';
export type GatewayErrorCode = 'route_not_found' | 'route_rejected' | 'upstream_error';
export declare class GatewayError extends Error {
    readonly code: GatewayErrorCode;
    readonly status: number;
    constructor(code: GatewayErrorCode, options?: {
        cause?: unknown;
    });
}
export interface AuthInjector {
    acquire(signal: AbortSignal): Promise<AuthLease>;
    afterUnauthorized(rejected: AuthLease, signal: AbortSignal): Promise<AuthLease>;
}
export interface GatewayRequest {
    method: string | undefined;
    path: string;
    headers: HeaderMap;
    /** Streamed body (HTTP entry) or buffered body (in-process client). */
    body?: Readable | Buffer | null;
    /** Re-generatable body for 401 replay; absent for one-shot streams. */
    bodyFactory?: () => Buffer;
    signal?: AbortSignal;
}
export interface GatewayResponse {
    status: number;
    headers: HeaderMap;
    body: Readable;
    /** Upstream sends for this logical request (1, or 2 after a replay). */
    attempts: number;
}
export interface ForwarderOptions {
    table: CompiledRouteTable;
    auth: AuthInjector;
    /** Extra request headers to strip (profile identity headers). */
    stripHeaders?: readonly string[];
}
export declare function createForwarder(options: ForwarderOptions): (req: GatewayRequest) => Promise<GatewayResponse>;
