/**
 * Route table compilation and matching (S3 consult verdict, Q6).
 *
 * Matching is exact on both ends: method + path on entry, and the
 * compiled upstream set on exit. No prefix matching, no wildcards, no
 * regex replacers, no request-supplied targets, no redirect following
 * (node:http never follows redirects on its own). Query keys are
 * allowlisted per route; `queryKeys: null` is a legacy-compat escape
 * that passes the query through unchanged and must never appear in a
 * new profile.
 */
import type { AuthScheme } from '../auth/token-manager.js';

export type WireProtocol = 'chat' | 'responses' | 'anthropic' | 'gemini';

export interface RouteRule {
  id: string;
  wireProtocol: WireProtocol;
  incoming: { method: string; path: string };
  upstream: { method: string; path: string };
  /** Allowed query keys. null = legacy passthrough (compat only). */
  queryKeys: readonly string[] | null;
  retryOnAuth401: boolean;
}

export interface RouteProfile {
  id: string;
  wireProtocol: WireProtocol;
  routes: RouteRule[];
  authSchemes: AuthScheme[];
  /**
   * Identity headers the credential provides (e.g. an account id).
   * Caller-supplied values are stripped on entry and the credential's
   * value is injected by the lease wrapper — never caller-overridable.
   */
  identityHeaders?: readonly string[];
  note?: string;
}

export interface MatchedRoute {
  route: RouteRule;
  /** Upstream path with only allowlisted query keys, rebuilt. */
  upstreamPath: string;
}

export interface CompiledRouteTable {
  targetOrigin: string;
  profileId: string;
  match(method: string | undefined, rawPath: string): MatchedRoute | null;
  /** Null when the path itself is malformed (vs. merely unmatched). */
  isPathValid(rawPath: string): boolean;
}

function fail(msg: string): never {
  throw new Error(`invalid route table: ${msg}`);
}

/** Strict path-shape validation: absolute path, no traversal, no ambiguous encoding. */
export function splitPath(rawPath: string): { path: string; query: string } | null {
  if (!rawPath.startsWith('/')) return null;
  if (rawPath.startsWith('//')) return null;
  if (rawPath.includes('://')) return null;
  const q = rawPath.indexOf('?');
  const path = q >= 0 ? rawPath.slice(0, q) : rawPath;
  const query = q >= 0 ? rawPath.slice(q + 1) : '';
  if (path.includes('\\')) return null;
  if (path.split('/').includes('..')) return null;
  if (/%2f|%5c|%00/i.test(path)) return null;
  try {
    const decoded = decodeURIComponent(path);
    if (decoded.includes('\0')) return null;
  } catch {
    return null;
  }
  return { path, query };
}

function rebuildQuery(query: string, allowed: readonly string[] | null): string | null {
  if (query === '') return '';
  if (allowed === null) return query;
  const params = new URLSearchParams(query);
  const kept = new URLSearchParams();
  for (const key of params.keys()) {
    if (!allowed.includes(key)) return null;
  }
  for (const [key, value] of params) kept.append(key, value);
  return kept.toString();
}

export function compileRoutes(targetBaseUrl: string, profile: RouteProfile): CompiledRouteTable {
  let target: URL;
  try {
    target = new URL(targetBaseUrl);
  } catch {
    fail(`target base URL is not a URL: ${targetBaseUrl}`);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') fail('target must be http or https');
  if (target.pathname !== '/' && target.pathname !== '') fail('target base URL must be origin-only (no path)');
  const seen = new Set<string>();
  const seenIds = new Set<string>();
  for (const route of profile.routes) {
    if (seenIds.has(route.id)) fail(`duplicate route id: ${route.id}`);
    seenIds.add(route.id);
    if (route.wireProtocol !== profile.wireProtocol) fail(`route ${route.id} wire protocol differs from profile`);
    for (const side of [route.incoming, route.upstream] as const) {
      if (!side.method || !side.path.startsWith('/')) fail(`route ${route.id} has a non-absolute ${side.method} ${side.path}`);
      if (side.path.split('/').includes('..')) fail(`route ${route.id} path traverses: ${side.path}`);
    }
    const key = `${route.incoming.method.toUpperCase()} ${route.incoming.path}`;
    if (seen.has(key)) fail(`duplicate incoming route: ${key}`);
    seen.add(key);
  }
  const origin = `${target.protocol}//${target.host}`;
  return {
    targetOrigin: origin,
    profileId: profile.id,
    isPathValid(rawPath: string): boolean {
      return splitPath(rawPath) !== null;
    },
    match(method: string | undefined, rawPath: string): MatchedRoute | null {
      const split = splitPath(rawPath);
      if (split === null) return null;
      const m = (method ?? '').toUpperCase();
      for (const route of profile.routes) {
        if (route.incoming.method.toUpperCase() !== m) continue;
        if (route.incoming.path !== split.path) continue;
        const query = rebuildQuery(split.query, route.queryKeys);
        if (query === null) return null;
        return { route, upstreamPath: query === '' ? route.upstream.path : `${route.upstream.path}?${query}` };
      }
      return null;
    },
  };
}
