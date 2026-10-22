import type { Job } from '../mcp/jobs.js';
import { type DecisionSnapshot, type DispositionInput, type Handoff, type HandoffAction, type HandoffStatus, type ReceiptInput, type StoredDisposition, type StoredReceipt } from './types.js';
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
export declare function validateReceiptArgs(raw: unknown): ReceiptInput;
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
    reportReceipt(input: ReceiptInput): StoredReceipt;
    status(handoffId: string): HandoffStatus;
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
