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
    incoming: {
        method: string;
        path: string;
    };
    upstream: {
        method: string;
        path: string;
    };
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
/** Strict path-shape validation: absolute path, no traversal, no ambiguous encoding. */
export declare function splitPath(rawPath: string): {
    path: string;
    query: string;
} | null;
export declare function compileRoutes(targetBaseUrl: string, profile: RouteProfile): CompiledRouteTable;
