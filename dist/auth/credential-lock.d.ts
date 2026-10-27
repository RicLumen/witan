export interface CredentialLockOptions {
    /** Milliseconds to wait for the socket lock before AUTH_BUSY. Default 10000. */
    lockTimeoutMs?: number;
}
/**
 * Owns the locks directory and serializes per-credential work across
 * processes (socket lock) and within this process (keyed mutex chain).
 */
export declare class CredentialLockManager {
    private readonly locksDir;
    private readonly tails;
    private readonly timeoutMs;
    constructor(locksDir: string, options?: CredentialLockOptions);
    withLock<T>(id: string, fn: () => Promise<T>): Promise<T>;
}
