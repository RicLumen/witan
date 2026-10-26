/**
 * Host-side auth proxy — thin compatibility layer over the gateway
 * forwarding core (S3 consult verdict, Q1).
 *
 * The forwarding loop now lives in src/gateway/; this module only adapts
 * the old options shape (fixed target + static credential) to a route
 * table with a static injector. The legacy injector explicitly selects
 * `bearer-and-x-api-key` ("legacy-both"); it is NOT a default for new
 * connections, which declare one scheme per profile. No production code
 * calls this module — only its tests — but the interface stays intact.
 *
 * Two behaviors are preserved from the old implementation: query strings
 * are tolerated on allowlisted paths (queryKeys null passthrough), and a
 * path-ful target base URL keeps its base path prepended upstream.
 * Error text is fixed per code; upstream messages are never echoed.
 */
import { AuthError } from '../auth/errors.js';
import type { AuthLease } from '../auth/token-manager.js';
import { compileRoutes, type RouteProfile } from '../gateway/routes.js';
import { startGatewayProxy } from '../gateway/proxy.js';
import { connectionTokens } from '../gateway/headers.js';
import type { AuthInjector } from '../gateway/forwarder.js';

export { connectionTokens };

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

export function isEndpointAllowed(method: string | undefined, path: string, endpoints: AllowedEndpoint[]): boolean {
  const clean = path.split('?')[0];
  const m = (method ?? '').toUpperCase();
  return endpoints.some((e) => e.method.toUpperCase() === m && e.path === clean);
}

export async function startAuthProxy(options: AuthProxyOptions): Promise<AuthProxy> {
  const target = new URL(options.targetBaseUrl);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`unsupported target protocol: ${target.protocol}`);
  }
  if (!options.apiKey) throw new Error('auth proxy requires a credential (held host-side only)');
  const endpoints = options.allowedEndpoints ?? [{ method: 'POST', path: '/v1/messages' }];
  const basePath = target.pathname.replace(/\/$/, '');
  const profile: RouteProfile = {
    id: 'legacy',
    wireProtocol: 'anthropic',
    authSchemes: ['bearer-and-x-api-key'],
    routes: endpoints.map((e, i) => ({
      id: `legacy-${i}`,
      wireProtocol: 'anthropic' as const,
      incoming: { method: e.method, path: e.path },
      upstream: { method: e.method, path: `${basePath}${e.path}` },
      queryKeys: null,
      retryOnAuth401: false,
    })),
  };
  const table = compileRoutes(`${target.protocol}//${target.host}`, profile);
  const auth: AuthInjector = {
    acquire: async (): Promise<AuthLease> => ({
      credentialVersion: 'legacy-static',
      apply: (headers: Record<string, string>): void => {
        headers.authorization = `Bearer ${options.apiKey}`;
        headers['x-api-key'] = options.apiKey;
      },
    }),
    afterUnauthorized: async (): Promise<AuthLease> => {
      throw new AuthError('UPSTREAM_AUTH_REJECTED', 'legacy proxy does not refresh');
    },
  };
  return startGatewayProxy({ table, auth });
}
