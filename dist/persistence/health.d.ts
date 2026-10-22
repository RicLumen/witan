/**
 * Shared persistence health (spec: docs/architecture/persistence.md).
 *
 * Modes are fixed at startup: 'durable' (default) or 'volatile' (only
 * via explicit opt-in). A durable write failure moves the process to
 * the terminal 'failed' state: every further state mutation is
 * rejected, reads keep serving memory, and responses carry
 * `persistence: "failed"` — the process never keeps writing on top of
 * a possibly diverged disk state. Only a restart (which rebuilds
 * memory from disk) reconciles.
 */
export type PersistenceMode = 'durable' | 'volatile' | 'failed';
export declare class PersistenceError extends Error {
    constructor(message: string);
}
export declare class PersistenceHealth {
    private readonly baseMode;
    private failedReason;
    constructor(baseMode: 'durable' | 'volatile');
    get mode(): PersistenceMode;
    get isVolatile(): boolean;
    /** Value for the `persistence` response field; undefined in healthy durable mode. */
    annotation(): 'volatile' | 'failed' | undefined;
    /** Reject a mutation when the process is in the failed state. */
    assertWritable(context: string): void;
    /**
     * Record a durable-write failure and return the error to throw for
     * the in-flight mutation. The mutation's outcome is indeterminate —
     * it may or may not be on disk; a restart decides from disk.
     */
    fail(context: string, err: unknown): PersistenceError;
}
