export interface RetryOptions {
    maxAttempts?: number;
    backoffMs?: number[];
    shouldRetry?: (error: unknown) => boolean;
}
export declare function isQuotaError(error: unknown): boolean;
export declare function isTransientError(error: unknown): boolean;
export declare function withRetry<T>(fn: () => Promise<T>, opts?: RetryOptions): Promise<T>;
