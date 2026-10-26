export interface CredentialLockOptions {
    /** Milliseconds to wait for the file lock before AUTH_BUSY. Default 10000. */
    lockTimeoutMs?: number;
}
/**
 * Owns the locks directory and serializes per-credential work across
 * processes (file lock) and within this process (keyed mutex chain).
 */
export declare class CredentialLockManager {
    private readonly locksDir;
    private readonly tails;
    private readonly timeoutMs;
    constructor(locksDir: string, options?: CredentialLockOptions);
    withLock<T>(id: string, fn: () => Promise<T>): Promise<T>;
}
