/**
 * Host handoff & execution-receipt protocol (docs/protocols/handoff-receipts.md).
 *
 * Witan never executes. A handoff freezes a decision-package snapshot
 * from a finished deliberation job; the host reports dispositions and
 * execution receipts back; this module validates referential integrity,
 * idempotency and conflicts, and reconciles. Every state is a host
 * claim, never a witan endorsement.
 */
export declare const DIGEST_VERSION = 1;
export interface DecisionSnapshot {
    digest_version: number;
    protocol: 'v1' | 'v2';
    /** Native result status, verbatim (v1: completed/partial/blocked; v2: completed/blocked/deadlock). */
    native_status: string;
    /** Deep-copied original action items, in result order. Untyped: the snapshot preserves them verbatim. */
    actions: Record<string, unknown>[];
}
export interface HandoffAction {
    action_key: string;
    source_action_id: string;
    host_added: boolean;
    source: Record<string, unknown>;
    added_by?: string;
    added_seq?: number;
}
export type DispositionKind = 'accepted' | 'declined' | 'deferred' | 'needs_human';
export interface DispositionInput {
    handoff_id: string;
    disposition_id: string;
    action_key: string;
    disposition: DispositionKind;
    host: string;
    at: string;
    note?: string;
}
export interface StoredDisposition extends DispositionInput {
    seq: number;
}
export type ReceiptOutcome = 'succeeded' | 'failed' | 'partial' | 'unknown';
export interface EvidenceRef {
    kind: string;
    ref: string;
    note?: string;
}
export interface ReceiptInput {
    handoff_id: string;
    receipt_id: string;
    package_digest?: string;
    action_key: string;
    attempt_id: string;
    host: string;
    at: string;
    outcome: ReceiptOutcome;
    summary?: string;
    evidence: EvidenceRef[];
    verification?: {
        method: string;
        by: string;
    };
}
export interface StoredReceipt extends ReceiptInput {
    seq: number;
}
export interface Handoff {
    handoff_id: string;
    created_at: string;
    job_id: string;
    digest: string;
    snapshot: DecisionSnapshot;
    actions: HandoffAction[];
    dispositions: StoredDisposition[];
    receipts: StoredReceipt[];
}
export interface ActionRollup {
    action_key: string;
    host_added: boolean;
    current_disposition: DispositionKind | null;
    latest_outcome: ReceiptOutcome | null;
    receipt_count: number;
    reported: boolean;
}
export interface HandoffStatus {
    handoff: Handoff;
    rollup: {
        per_action: ActionRollup[];
        counts: {
            actions: number;
            reported_actions: number;
            receipts: number;
            dispositions: number;
        };
    };
}
