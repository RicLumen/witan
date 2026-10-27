/**
 * The single forwarding core (S3 consult verdict, Q1/Q6).
 *
 * One loop serves both entries: the loopback HTTP proxy and the
 * in-process native API client. It fixes the target origin, matches the
 * exact route table, filters headers both ways, streams bodies, never
 * follows redirects, and applies the 401 rule: at most one conditional
 * replay, only when the route allows it and the body can be regenerated
 * (bodyFactory). Without a replayable body the original 401 is returned
 * — the refresh still runs so later requests benefit, but the current
 * request is not silently retried on a stream that cannot be rewound.
 * Error text is fixed per code; upstream messages are never echoed
 * (they may carry backend internals).
 */
import { request as httpRequest, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable as ReadableStream } from 'node:stream';
import type { Readable } from 'node:stream';
import { AuthError } from '../auth/errors.js';
import type { AuthLease } from '../auth/token-manager.js';
import { filterRequestHeaders, filterResponseHeaders, type HeaderMap } from './headers.js';
import type { CompiledRouteTable } from './routes.js';

export type GatewayErrorCode = 'route_not_found' | 'route_rejected' | 'upstream_error';

export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly status: number;

  constructor(code: GatewayErrorCode, options?: { cause?: unknown }) {
    super(`gateway error: ${code}`);
    this.name = 'GatewayError';
    this.code = code;
    this.status = code === 'upstream_error' ? 502 : 404;
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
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

/**
 * Entity headers describe the ORIGINAL body; they are invalid for the
 * replacement body and must not survive (a stale content-length or
 * content-encoding would corrupt the downstream HTTP framing).
 */
const STALE_ENTITY_HEADERS = new Set([
  'content-length', 'content-type', 'content-encoding', 'content-language',
  'content-location', 'content-md5', 'etag', 'last-modified', 'transfer-encoding',
]);

/**
 * Error responses never carry upstream bodies (they may contain backend
 * internals or secret canaries). The status is preserved; the body is
 * fixed text with freshly computed entity headers. The original stream
 * is destroyed, not drained, so a never-ending upstream body cannot
 * hold the return hostage.
 */
function normalizeError(res: GatewayResponse): GatewayResponse {
  const code = res.status === 401 ? 'upstream_auth_rejected' : 'upstream_error';
  const bodyText = `gateway error: ${code}`;
  try { res.body.destroy(); } catch { /* already gone */ }
  const headers: HeaderMap = {};
  for (const [key, value] of Object.entries(res.headers)) {
    if (STALE_ENTITY_HEADERS.has(key)) continue;
    headers[key] = value;
  }
  headers['content-type'] = 'text/plain';
  headers['content-length'] = String(Buffer.byteLength(bodyText));
  return { status: res.status, headers, body: ReadableStream.from([bodyText]), attempts: res.attempts };
}

export function createForwarder(options: ForwarderOptions): (req: GatewayRequest) => Promise<GatewayResponse> {
  const { table, auth, stripHeaders = [] } = options;
  const target = new URL(table.targetOrigin);
  const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;

  const send = (req: GatewayRequest, lease: AuthLease, matchedUpstreamPath: string, upstreamMethod: string, body: Readable | Buffer | null | undefined, attempts: number): Promise<GatewayResponse> => {
    const headers = filterRequestHeaders(req.headers, stripHeaders);
    lease.apply(headers as Record<string, string>);
    return new Promise<GatewayResponse>((resolve, reject) => {
      let upstreamReq: ClientRequest;
      try {
        upstreamReq = requestFn(
          {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port ? Number(target.port) : undefined,
            path: matchedUpstreamPath,
            method: upstreamMethod,
            headers: headers as Record<string, string | string[] | undefined>,
            signal: req.signal,
          },
          (upstreamRes) => {
            resolve({
              status: upstreamRes.statusCode ?? 502,
              headers: filterResponseHeaders(upstreamRes.headers as HeaderMap, stripHeaders),
              body: upstreamRes,
              attempts,
            });
          }
        );
      } catch (err) {
        reject(new GatewayError('upstream_error', { cause: err }));
        return;
      }
      upstreamReq.on('error', (err) => {
        if (req.signal?.aborted) {
          reject(new AuthError('REQUEST_CANCELLED', 'request cancelled'));
          return;
        }
        reject(new GatewayError('upstream_error', { cause: err }));
      });
      if (body === undefined || body === null) {
        upstreamReq.end();
      } else if (Buffer.isBuffer(body)) {
        upstreamReq.end(body);
      } else {
        body.on('error', () => { upstreamReq.destroy(); });
        body.pipe(upstreamReq);
      }
    });
  };

  return async (req: GatewayRequest): Promise<GatewayResponse> => {
    if (!table.isPathValid(req.path)) throw new GatewayError('route_rejected');
    const matched = table.match(req.method, req.path);
    if (matched === null) throw new GatewayError('route_not_found');
    // A missing caller signal means "no cancellation": auth gets a
    // never-aborting signal, and the upstream request runs unbounded.
    const authSignal = req.signal ?? new AbortController().signal;
    const lease = await auth.acquire(authSignal);
    if (req.signal?.aborted) {
      throw new AuthError('REQUEST_CANCELLED', 'caller cancelled before the business request');
    }
    const first = await send(req, lease, matched.upstreamPath, matched.route.upstream.method, req.body, 1);
    if (first.status !== 401) return first.status >= 400 ? normalizeError(first) : first;
    let refreshed: AuthLease | null = null;
    try {
      refreshed = await auth.afterUnauthorized(lease, authSignal);
    } catch {
      // The refresh failed (possibly tombstoning the credential for later
      // calls), but this request's honest answer is still the 401.
      return normalizeError(first);
    }
    if (refreshed !== null && matched.route.retryOnAuth401 && req.bodyFactory) {
      if (req.signal?.aborted) {
        throw new AuthError('REQUEST_CANCELLED', 'caller cancelled before the replay');
      }
      // The first body is an error body we discard: destroy it instead
      // of draining it, so a never-ending 401 stream cannot stall the
      // replay (and a cancelled caller is not waited on either).
      try { first.body.destroy(); } catch { /* already gone */ }
      const replayBody = req.bodyFactory();
      const second = await send(req, refreshed, matched.upstreamPath, matched.route.upstream.method, replayBody, 2);
      return second.status >= 400 ? normalizeError(second) : second;
    }
    return normalizeError(first);
  };
}
