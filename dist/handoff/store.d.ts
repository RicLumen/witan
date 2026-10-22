import type { Job } from '../mcp/jobs.js';
import { type DecisionSnapshot, type DispositionInput, type Handoff, type HandoffAction, type HandoffStatus, type ReceiptInput, type StoredDisposition, type StoredReceipt } from './types.js';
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
export declare function validateReceiptArgs(raw: unknown): ReceiptInput;
/** Build the frozen decision snapshot from a job's materialized result. Throws when no result exists yet. */
export declare function snapshotFromJob(job: Job): DecisionSnapshot;
export declare class HandoffStore {
    private byId;
    private byJob;
    private lastSeq;
    private nextSeq;
    private requireHandoff;
    private requireAction;
    /** One handoff per job; repeat calls return the existing handoff — checked BEFORE the job lookup, so eviction is safe. */
    createHandoff(getJob: (id: string) => Job | undefined, jobId: string): Handoff;
    addHostAction(input: AddHostActionInput): HandoffAction;
    reportDisposition(input: DispositionInput): StoredDisposition;
    reportReceipt(input: ReceiptInput): StoredReceipt;
    status(handoffId: string): HandoffStatus;
}
