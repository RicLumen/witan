import { connectionTokens } from '../gateway/headers.js';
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
export declare function isEndpointAllowed(method: string | undefined, path: string, endpoints: AllowedEndpoint[]): boolean;
export declare function startAuthProxy(options: AuthProxyOptions): Promise<AuthProxy>;
