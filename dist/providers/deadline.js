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
export const DEFAULT_CALL_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * Node clamps a larger `setTimeout` delay to 1ms. Reject that at load
 * time instead of turning a long deadline into an instant failure.
 */
export const MAX_CALL_TIMEOUT_MS = 2_147_483_647;
/** Participant value wins over the connection, then the 10-minute default. */
export function resolveCallTimeoutMs(participantMs, connectionMs) {
    return participantMs ?? connectionMs ?? DEFAULT_CALL_TIMEOUT_MS;
}
/** A generation deadline elapsed. The attempt is a failure, not a hang. */
export class CallTimeoutError extends Error {
    timeoutMs;
    constructor(timeoutMs) {
        super(`timed out after ${timeoutMs}ms`);
        this.timeoutMs = timeoutMs;
        this.name = 'CallTimeoutError';
    }
}
/**
 * True for this module's deadline and for the CLI transport's
 * `${binary} timed out after Nms` error. A run-level abort uses a
 * different message and is not a per-call timeout.
 */
export function isCallTimeout(err, deadlineAborted = false) {
    if (deadlineAborted || err instanceof CallTimeoutError)
        return true;
    const message = err instanceof Error ? err.message : '';
    return /(?:^| )timed out after \d+ms$/.test(message);
}
