import type { Job } from '../mcp/jobs.js';
import { type AssignmentClosureInput, type DecisionSnapshot, type DispositionInput, type Handoff, type HandoffAction, type HandoffStatus, type HumanAssignmentInput, type HumanSource, type ReceiptInput, type RiskNote, type StoredAssignment, type StoredClosure, type StoredDisposition, type StoredReceipt } from './types.js';
import type { HandoffEvent } from '../persistence/handoff-log.js';
import type { PersistenceHealth } from '../persistence/health.js';
/** Retention cap (spec: docs/architecture/persistence.md) — checked only for genuinely new handoffs, after the existing-handoff lookup. */
export declare const MAX_HANDOFFS = 10000;
export interface HandoffStoreOptions {
    /** Append one committed event BEFORE the in-memory mutation is applied. Must throw on failure. */
    appendEvent?: (event: HandoffEvent) => void;
    health?: PersistenceHealth;
    maxHandoffs?: number;
}
export declare function validateCreateHandoffArgs(raw: unknown): {
    job_id: string;
};
export declare function validateStatusArgs(raw: unknown): {
    handoff_id: string;
    include_manifests: boolean;
};
export interface AddHostActionInput {
    handoff_id: string;
    source_action_id: string;
    source: Record<string, unknown>;
    host: string;
}
export declare function validateAddHostActionArgs(raw: unknown): AddHostActionInput;
export declare function validateDispositionArgs(raw: unknown): DispositionInput;
/**
 * Round-3 P2: field-shape validators shared by the live arg validators
 * and the replay path, so a history the live store would have rejected
 * is rejected at startup too. `tool` is the error prefix: the live
 * validators pass their tool name, replay passes a `replay:<kind>` tag
 * whose errors are re-wrapped by replay()'s startup-refusal message.
 */
export declare function validateEvidenceItems(tool: string, evidence: unknown): {
    kind: string;
    ref: string;
    note?: string;
}[];
export declare function validateVerificationField(tool: string, raw: Record<string, unknown>): {
    method: string;
    by: string;
} | undefined;
/** human_source shape validator, shared by the live arg validator and replay. */
export declare function validateHumanSource(tool: string, raw: unknown): HumanSource;
export declare function validateReceiptArgs(raw: unknown): ReceiptInput;
/** risk_notes item validator, shared by the live arg validator and replay. */
export declare function validateRiskNotes(tool: string, raw: unknown): RiskNote[];
/**
 * due_at must be ISO 8601 with an explicit timezone (Z or ±hh:mm) so
 * the overdue derivation is unambiguous. Calendar validity is checked
 * component-wise: Date.parse silently rolls nonexistent dates over
 * (2026-02-30 → Mar 2), so it cannot be the only check.
 */
export declare function isIsoWithTimezone(s: string): boolean;
export declare function validateAssignmentArgs(raw: unknown): HumanAssignmentInput;
export declare function validateClosureArgs(raw: unknown): AssignmentClosureInput;
/** Build the frozen decision snapshot from a job's materialized result. Throws when no result exists yet. */
export declare function snapshotFromJob(job: Job): DecisionSnapshot;
export declare class HandoffStore {
    private readonly opts;
    private byId;
    private byJob;
    private lastSeq;
    private seqGlobal;
    constructor(opts?: HandoffStoreOptions);
    /** Next per-handoff sequence number, without allocating it. */
    private peekSeq;
    /**
     * Durably append the event for a mutation BEFORE applying it in
     * memory (commit boundary = the append). Idempotent retries never
     * reach this point — they append nothing. A failed append aborts
     * the mutation with memory untouched and marks health failed.
     */
    private emit;
    /** All handoffs in creation order (deep clones). */
    listHandoffs(): Handoff[];
    get handoffCount(): number;
    get seqGlobalHighWater(): number;
    private requireHandoff;
    private requireAction;
    /** One handoff per job; repeat calls return the existing handoff — checked BEFORE the job lookup, so eviction is safe. */
    createHandoff(getJob: (id: string) => Job | undefined, jobId: string): Handoff;
    addHostAction(input: AddHostActionInput): HandoffAction;
    reportDisposition(input: DispositionInput): StoredDisposition;
    reportReceipt(rawInput: ReceiptInput): StoredReceipt;
    /** Whether the assignment already has a closure recorded. */
    private isClosed;
    /** The currently open assignment for an action, if any (ledger rule: at most one). */
    private openAssignmentFor;
    /**
     * Create a human assignment (HIL spec). The digest is recomputed
     * here from the submitted content fields — never taken from the
     * caller — and the manifest is produced by the caller's renderer
     * INSIDE this synchronous critical section (given the validated
     * input, the action, and the digest), then stored verbatim,
     * frozen. Idempotency is checked BEFORE any state validation: a
     * same-id, same-payload retry returns the existing record (with
     * its originally stored manifest; the renderer is not re-invoked)
     * even if the assignment has since been closed or superseded, or
     * another assignment is now open for the action.
     */
    createHumanAssignment(rawInput: HumanAssignmentInput, render: (ctx: {
        input: HumanAssignmentInput;
        action: HandoffAction;
        manifestDigest: string;
    }) => {
        manifest: string;
        template_version: number;
    }): StoredAssignment;
    /**
     * Close a human assignment (HIL spec). Closure is a management
     * decision recorded as its own event; it asserts nothing about
     * execution. Idempotent retries (same closure_id, same payload)
     * return the existing closure even though the assignment is closed.
     */
    closeHumanAssignment(rawInput: AssignmentClosureInput): StoredClosure;
    status(handoffId: string, opts?: {
        now?: Date;
        includeManifests?: boolean;
    }): HandoffStatus;
    /**
     * Rebuild a store from a committed event history (startup replay /
     * state export). Uses a dedicated restore path: no job lookups, no
     * new ids or timestamps, no event emission. The validation set is
     * the in-memory invariant set — a history the live store would have
     * rejected is rejected here too, and the file is never modified.
     */
    static fromEvents(events: HandoffEvent[], opts?: HandoffStoreOptions): HandoffStore;
    private replay;
}
