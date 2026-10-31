/**
 * Per-call generation deadline.
 *
 * CLI transports already bound a request at 10 minutes. Gateway calls and
 * the v1 engine did not, so a stalled upstream hung the run. The same
 * default applies everywhere a participant or connection does not set
 * `call_timeout_ms`. Zero is not a config value: a call with no deadline
 * hangs, and the loader rejects it.
 */
/** Matches the CLI transport default (`src/providers/cli/base.ts`). */
export declare const DEFAULT_CALL_TIMEOUT_MS: number;
/**
 * Node clamps a larger `setTimeout` delay to 1ms. Reject that at load
 * time instead of turning a long deadline into an instant failure.
 */
export declare const MAX_CALL_TIMEOUT_MS = 2147483647;
/** Participant value wins over the connection, then the 10-minute default. */
export declare function resolveCallTimeoutMs(participantMs?: number, connectionMs?: number): number;
/** A generation deadline elapsed. The attempt is a failure, not a hang. */
export declare class CallTimeoutError extends Error {
    readonly timeoutMs: number;
    constructor(timeoutMs: number);
}
/**
 * True for this module's deadline and for the CLI transport's
 * `${binary} timed out after Nms` error. A run-level abort uses a
 * different message and is not a per-call timeout.
 */
export declare function isCallTimeout(err: unknown, deadlineAborted?: boolean): boolean;
