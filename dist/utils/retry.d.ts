export interface RetryOptions {
    maxAttempts?: number;
    backoffMs?: number[];
    shouldRetry?: (error: unknown) => boolean;
    signal?: AbortSignal;
}
export declare function isQuotaError(error: unknown): boolean;
export declare function isTransientError(error: unknown): boolean;
/** Respect both standard Retry-After (seconds/date) and provider millisecond hints. */
export declare function retryAfterMs(error: unknown): number;
export declare function withRetry<T>(fn: () => Promise<T>, opts?: RetryOptions): Promise<T>;
