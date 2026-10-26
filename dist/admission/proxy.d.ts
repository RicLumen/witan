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
/**
 * Header names declared by a Connection header value (RFC 9110 §7.6.1).
 * Node lowercases incoming header names, so tokens are lowercased here too.
 * The Connection header itself is already dropped by the HOP_HEADERS filter;
 * the headers it NAMES must be dropped as well, or they leak hop-by-hop.
 */
export declare function connectionTokens(value: string | string[] | undefined): string[];
export declare function isEndpointAllowed(method: string | undefined, path: string, endpoints: AllowedEndpoint[]): boolean;
export declare function startAuthProxy(options: AuthProxyOptions): Promise<AuthProxy>;
