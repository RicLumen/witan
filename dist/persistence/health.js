export class PersistenceError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PersistenceError';
    }
}
export class PersistenceHealth {
    baseMode;
    failedReason;
    constructor(baseMode) {
        this.baseMode = baseMode;
    }
    get mode() {
        return this.failedReason ? 'failed' : this.baseMode;
    }
    get isVolatile() {
        return this.baseMode === 'volatile';
    }
    /** Value for the `persistence` response field; undefined in healthy durable mode. */
    annotation() {
        if (this.failedReason)
            return 'failed';
        return this.baseMode === 'volatile' ? 'volatile' : undefined;
    }
    /** Reject a mutation when the process is in the failed state. */
    assertWritable(context) {
        if (this.failedReason) {
            throw new PersistenceError(`${context}: persistence failed earlier (${this.failedReason}); restart to reconcile state from disk`);
        }
    }
    /**
     * Record a durable-write failure and return the error to throw for
     * the in-flight mutation. The mutation's outcome is indeterminate —
     * it may or may not be on disk; a restart decides from disk.
     */
    fail(context, err) {
        const detail = err instanceof Error ? err.message : String(err);
        if (!this.failedReason)
            this.failedReason = `${context}: ${detail}`;
        return new PersistenceError(`${context}: durable write failed (${detail}); the change may or may not be persisted — restart to reconcile`);
    }
}
