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
/**
 * HIL: provenance of a human-originated report, as relayed by the
 * host. Recorded verbatim; `via` distinguishes direct human feedback
 * from the host's own observation and is never rewritten.
 */
export interface HumanSource {
    executor_label?: string;
    via: 'human_feedback' | 'host_observation';
    /** Absent = unknown. false = executed without completing the confirmations; still recorded. */
    confirmations_completed?: boolean;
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
    /** HIL: link this report to a human assignment of the same action. */
    assignment_id?: string;
    /** HIL: only valid together with assignment_id. */
    human_source?: HumanSource;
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
    /** HIL (docs/protocols/hil-handoff.md): human assignments and their closures. */
    assignments: StoredAssignment[];
    closures: StoredClosure[];
}
export declare const ASSIGNMENT_DIGEST_VERSION = 1;
export declare const MANIFEST_TEMPLATE_VERSION = 1;
export type RiskSource = 'deliberation' | 'host' | 'unassessed';
export interface RiskNote {
    category: string;
    detail: string;
    source: RiskSource;
}
/**
 * A human assignment: one arrangement to have a person carry out one
 * handoff action in an environment the host cannot reach. Submitted
 * fields are frozen at creation; changing scope means closing this
 * assignment and creating a new one that supersedes it.
 */
export interface HumanAssignmentInput {
    handoff_id: string;
    assignment_id: string;
    action_key: string;
    created_by: string;
    /** Host timestamp; recorded only, never used for ordering. */
    at: string;
    /** Executor's self-reported label, relayed by the host. Not an identity. */
    executor_label?: string;
    instructions: string;
    context?: string;
    environment?: string;
    expected_result?: string;
    stop_conditions?: string[];
    confirmation_requirements?: string[];
    /** Required (may be empty = host declares no risk noted). Never null. */
    risk_notes: RiskNote[];
    /** ISO 8601 with timezone; drives the derived overdue flag only. */
    due_at?: string;
    supersedes?: string;
}
export interface StoredAssignment extends HumanAssignmentInput {
    seq: number;
    /** Content digest over the submitted content fields (see digest.ts). */
    manifest_digest: string;
    /** The manifest text rendered at creation, frozen verbatim. */
    manifest: string;
    template_version: number;
}
export type ClosureReason = 'completed' | 'withdrawn' | 'superseded' | 'abandoned';
/** Closing an assignment is a host management decision, not a result. */
export interface AssignmentClosureInput {
    handoff_id: string;
    assignment_id: string;
    closure_id: string;
    by: string;
    at: string;
    reason: ClosureReason;
    note?: string;
}
export interface StoredClosure extends AssignmentClosureInput {
    seq: number;
}
export interface ActionRollup {
    action_key: string;
    host_added: boolean;
    current_disposition: DispositionKind | null;
    latest_outcome: ReceiptOutcome | null;
    receipt_count: number;
    reported: boolean;
}
/** The stored assignment record as returned by status: everything except the manifest text. */
export type AssignmentRecord = Omit<StoredAssignment, 'manifest'>;
export interface AssignmentProjection {
    status: 'open' | 'closed';
    closure: StoredClosure | null;
    /** Derived at query time: due_at passed while still open. Never persisted, never triggers anything. */
    overdue: boolean;
    receipts: {
        receipt_id: string;
        attempt_id: string;
        outcome: ReceiptOutcome;
        at: string;
        human_source?: HumanSource;
    }[];
}
export interface AssignmentStatusEntry {
    record: AssignmentRecord;
    projection: AssignmentProjection;
    /** Present only when the caller asked for manifests: the stored text, verbatim, never re-rendered. */
    manifest?: string;
}
export interface HandoffStatus {
    /**
     * The handoff record as a status VIEW: assignment entries carry no
     * manifest text here (in either mode) — the text is available only
     * via `assignments[].manifest` when explicitly requested, so the
     * default response never duplicates it. Storage is unaffected.
     */
    handoff: Omit<Handoff, 'assignments'> & {
        assignments: AssignmentRecord[];
    };
    rollup: {
        per_action: ActionRollup[];
        counts: {
            actions: number;
            reported_actions: number;
            receipts: number;
            dispositions: number;
            assignments: number;
            open_assignments: number;
            overdue_assignments: number;
        };
    };
    assignments: AssignmentStatusEntry[];
}
