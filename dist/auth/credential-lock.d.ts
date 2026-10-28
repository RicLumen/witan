export interface CredentialLockOptions {
    /** Milliseconds to wait for the lock before AUTH_BUSY. Default 10000. */
    lockTimeoutMs?: number;
    /** Milliseconds to wait for a commit ack before the holder is killed. Default 10000. */
    commitTimeoutMs?: number;
}
/**
 * Handle handed to the guarded transaction: the lock-loss signal fires
 * when the holder dies after acquisition, isLost() reports the same
 * fact synchronously for commit guards, and commit() routes the write
 * through the holder process itself.
 */
export interface LockHandle {
    signal: AbortSignal;
    isLost(): boolean;
    commit(path: string, content: string): Promise<void>;
}
/**
 * Owns the locks directory and serializes per-credential work across
 * processes (flock child) and within this process (keyed mutex chain).
 */
export declare class CredentialLockManager {
    private readonly locksDir;
    private readonly tails;
    private readonly timeoutMs;
    private readonly commitTimeoutMs;
    constructor(locksDir: string, options?: CredentialLockOptions);
    withLock<T>(id: string, fn: (lock: LockHandle) => Promise<T>): Promise<T>;
}
