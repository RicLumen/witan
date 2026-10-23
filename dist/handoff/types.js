/**
 * Host handoff & execution-receipt protocol (docs/protocols/handoff-receipts.md).
 *
 * Witan never executes. A handoff freezes a decision-package snapshot
 * from a finished deliberation job; the host reports dispositions and
 * execution receipts back; this module validates referential integrity,
 * idempotency and conflicts, and reconciles. Every state is a host
 * claim, never a witan endorsement.
 */
export const DIGEST_VERSION = 1;
