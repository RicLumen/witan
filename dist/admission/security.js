/**
 * Security failure (spec §6, three-failure distinction).
 *
 * A SecurityFailure is NOT an ordinary participant failure and NOT an
 * availability failure: it means isolation failed, a privilege escalation
 * succeeded, evidence is anomalous, or the sandbox could not be
 * established (publish/verification/guard failure). It is run-fatal:
 * engines must NOT swallow it as a degraded participant or an absent
 * vote — it aborts the whole run, invalidates the run's outputs, and
 * voids the checkpoint (terminal settlement deletes it; a run carrying
 * the marker permanently refuses resume). It is never retried
 * (see isTransientError) and never treated as an expected refusal:
 * an expected refusal (tool reliably refused, no side effect) is not a
 * security failure, and a refusal with no valid text is an availability
 * failure, not a security failure.
 */
export class SecurityFailure extends Error {
    constructor(message) {
        super(message);
        this.name = 'SecurityFailure';
    }
}
