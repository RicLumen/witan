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
 * - forwards only to the single configured target base URL, only paths
 *   under the allowlist (default /v1/);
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

export interface AuthProxyOptions {
  /** Target base URL, e.g. https://api.deepseek.com (no trailing path). */
  targetBaseUrl: string;
  /** Credential attached as `Authorization: Bearer <apiKey>`. Held only here. */
  apiKey: string;
  /** Allowed request path prefixes. Defaults to ['/v1/']. */
  allowedPathPrefixes?: string[];
}

export interface AuthProxy {
  /** Local URL for the sandboxed CLI, e.g. http://127.0.0.1:PORT. */
  url: string;
  close(): Promise<void>;
}

const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

export function isPathAllowed(path: string, prefixes: string[]): boolean {
  const clean = path.split('?')[0];
  return prefixes.some((prefix) => {
    if (prefix.endsWith('/')) return clean.startsWith(prefix);
    return clean === prefix || clean.startsWith(`${prefix}/`);
  });
}

export async function startAuthProxy(options: AuthProxyOptions): Promise<AuthProxy> {
  const target = new URL(options.targetBaseUrl);
  const prefixes = options.allowedPathPrefixes ?? ['/v1/'];
  if (!options.apiKey) throw new Error('auth proxy requires a credential (held host-side only)');
  const requestFn = target.protocol === 'https:' ? httpsRequest : target.protocol === 'http:' ? httpRequest : null;
  if (!requestFn) throw new Error(`unsupported target protocol: ${target.protocol}`);

  const server: HttpServer = createServer((req, res) => {
    const path = req.url ?? '/';
    if (!isPathAllowed(path, prefixes)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('path not allowed by auth proxy');
      return;
    }
    const headers: Record<string, string | string[] | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_HEADERS.has(key.toLowerCase())) continue;
      headers[key] = value;
    }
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
