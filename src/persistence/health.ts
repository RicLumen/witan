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

export class PersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PersistenceError';
  }
}

export class PersistenceHealth {
  private failedReason: string | undefined;

  constructor(private readonly baseMode: 'durable' | 'volatile') {}

  get mode(): PersistenceMode {
    return this.failedReason ? 'failed' : this.baseMode;
  }

  get isVolatile(): boolean {
    return this.baseMode === 'volatile';
  }

  /** Value for the `persistence` response field; undefined in healthy durable mode. */
  annotation(): 'volatile' | 'failed' | undefined {
    if (this.failedReason) return 'failed';
    return this.baseMode === 'volatile' ? 'volatile' : undefined;
  }

  /** Reject a mutation when the process is in the failed state. */
  assertWritable(context: string): void {
    if (this.failedReason) {
      throw new PersistenceError(
        `${context}: persistence failed earlier (${this.failedReason}); restart to reconcile state from disk`
      );
    }
  }

  /**
   * Record a durable-write failure and return the error to throw for
   * the in-flight mutation. The mutation's outcome is indeterminate —
   * it may or may not be on disk; a restart decides from disk.
   */
  fail(context: string, err: unknown): PersistenceError {
    const detail = err instanceof Error ? err.message : String(err);
    if (!this.failedReason) this.failedReason = `${context}: ${detail}`;
    return new PersistenceError(
      `${context}: durable write failed (${detail}); the change may or may not be persisted — restart to reconcile`
    );
  }
}
