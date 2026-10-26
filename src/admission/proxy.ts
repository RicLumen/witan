/**
 * Host-side auth proxy (spec §5 auth zone).
 *
 * The proxy lives OUTSIDE the sandbox and holds credentials. The sandboxed
 * CLI only ever sees the proxy URL (via env); no credential travels into
 * the sandbox env or files, so even a /proc or env leak inside cannot
 * expose one. The proxy is therefore inside the trusted computing base:
 * it must be minimal, forward-only, and must never log request or
 * response bodies (it touches deliberation content).
 *
 * Rules, all fail-closed:
 * - binds 127.0.0.1 only (loopback; the sandbox reaches it via share-net);
 * - forwards only to the single configured target base URL, only for
 *   allowlisted (method, exact path) pairs (default: POST /v1/messages
 *   only — a prefix allowlist would also admit sibling endpoints and
 *   any method, e.g. GET /v1/models or POST /v1/admin);
 * - overwrites any incoming Authorization with the configured credential
 *   (the CLI is configured without credentials, so none should arrive);
 * - overwrites any incoming x-api-key with the same credential (Anthropic
 *   authenticates on x-api-key, not Authorization: overwriting only
 *   Authorization would let a CLI-supplied x-api-key reach the backend
 *   unpinned, defeating the proxy as the single credential holder);
 * - strips set-cookie / authorization from responses (defense in depth);
 * - streams bodies (no buffering, no size cap beyond what the endpoints
 *   themselves enforce); any transport error fails the request, never
 *   falls back to a direct connection.
 */
import { createServer, request as httpRequest, type Server as HttpServer } from 'node:http';
import { request as httpsRequest } from 'node:https';

export interface AllowedEndpoint {
  method: string;
  path: string;
}

export interface AuthProxyOptions {
  /** Target base URL, e.g. https://api.deepseek.com (no trailing path). */
  targetBaseUrl: string;
  /** Credential attached as `Authorization: Bearer <apiKey>`. Held only here. */
  apiKey: string;
  /**
   * Allowed (method, exact path) pairs. Defaults to POST /v1/messages
   * only. Paths match exactly (query strings tolerated); no prefix or
   * subpath matching, and the method is part of the authorization —
   * a GET on an allowed path is still rejected.
   */
  allowedEndpoints?: AllowedEndpoint[];
}

export interface AuthProxy {
  /** Local URL for the sandboxed CLI, e.g. http://127.0.0.1:PORT. */
  url: string;
  close(): Promise<void>;
}

const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/**
 * Header names declared by a Connection header value (RFC 9110 §7.6.1).
 * Node lowercases incoming header names, so tokens are lowercased here too.
 * The Connection header itself is already dropped by the HOP_HEADERS filter;
 * the headers it NAMES must be dropped as well, or they leak hop-by-hop.
 */
export function connectionTokens(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(',') : value ?? '';
  return raw.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
}

export function isEndpointAllowed(method: string | undefined, path: string, endpoints: AllowedEndpoint[]): boolean {
  const clean = path.split('?')[0];
  const m = (method ?? '').toUpperCase();
  return endpoints.some((e) => e.method.toUpperCase() === m && e.path === clean);
}

export async function startAuthProxy(options: AuthProxyOptions): Promise<AuthProxy> {
  const target = new URL(options.targetBaseUrl);
  const endpoints = options.allowedEndpoints ?? [{ method: 'POST', path: '/v1/messages' }];
  if (!options.apiKey) throw new Error('auth proxy requires a credential (held host-side only)');
  const requestFn = target.protocol === 'https:' ? httpsRequest : target.protocol === 'http:' ? httpRequest : null;
  if (!requestFn) throw new Error(`unsupported target protocol: ${target.protocol}`);

  const server: HttpServer = createServer((req, res) => {
    const path = req.url ?? '/';
    if (!isEndpointAllowed(req.method, path, endpoints)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('endpoint not allowed by auth proxy');
      return;
    }
    const headers: Record<string, string | string[] | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_HEADERS.has(key.toLowerCase())) continue;
      headers[key] = value;
    }
    // Never forward the downstream Host header: the sandboxed CLI talks to
    // the proxy's loopback address, and real backends behind Host-validating
    // front doors (e.g. CloudFront) reject a foreign Host with a TLS alert
    // or HTTP 403. The local stub masked this because it ignores Host.
    // Deleting it lets node set Host from the target hostname instead.
    delete headers.host;
    // Hop-by-hop headers named by the downstream Connection header, plus
    // proxy credentials, must not reach the backend either (RFC 9110
    // §7.6.1, §11.7.2). Connection itself is already dropped above, so its
    // tokens are read from the original request headers.
    delete headers['proxy-authorization'];
    for (const token of connectionTokens(req.headers.connection)) delete headers[token];
    headers.authorization = `Bearer ${options.apiKey}`;
    headers['x-api-key'] = options.apiKey;
    const upstream = requestFn(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port ? Number(target.port) : undefined,
        path: `${target.pathname.replace(/\/$/, '')}${path}`,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        const outHeaders: Record<string, string | string[] | undefined> = {};
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined || HOP_HEADERS.has(key.toLowerCase())) continue;
          if (key.toLowerCase() === 'set-cookie' || key.toLowerCase() === 'authorization') continue;
          outHeaders[key] = value;
        }
        // Mirror of the request direction: drop hop-by-hop headers named by
        // the upstream Connection header, and the proxy-auth challenge
        // header (RFC 9110 §7.6.1, §11.7.2).
        delete outHeaders['proxy-authenticate'];
        for (const token of connectionTokens(upstreamRes.headers.connection)) delete outHeaders[token];
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`auth proxy upstream error: ${(err as Error).message}`);
    });
    req.pipe(upstream);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('auth proxy failed to bind loopback');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
