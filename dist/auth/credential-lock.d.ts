export interface CredentialLockOptions {
    /** Milliseconds to wait for the lock before AUTH_BUSY. Default 10000. */
    lockTimeoutMs?: number;
}
/**
 * Handle handed to the guarded transaction: the lock-loss signal fires
 * when the holder child dies after acquisition, and isLost() reports
 * the same fact synchronously for commit guards.
 */
export interface LockHandle {
    signal: AbortSignal;
    isLost(): boolean;
}
/**
 * Owns the locks directory and serializes per-credential work across
 * processes (flock child) and within this process (keyed mutex chain).
 */
export declare class CredentialLockManager {
    private readonly locksDir;
    private readonly tails;
    private readonly timeoutMs;
    constructor(locksDir: string, options?: CredentialLockOptions);
    withLock<T>(id: string, fn: (lock: LockHandle) => Promise<T>): Promise<T>;
}
