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
export declare function isPathAllowed(path: string, prefixes: string[]): boolean;
export declare function startAuthProxy(options: AuthProxyOptions): Promise<AuthProxy>;
