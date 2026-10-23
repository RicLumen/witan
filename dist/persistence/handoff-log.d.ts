import type { Handoff, HandoffAction, StoredAssignment, StoredClosure, StoredDisposition, StoredReceipt } from '../handoff/types.js';
export type HandoffEvent = {
    v: 1;
    seq_global: number;
    at: string;
    kind: 'handoff_created';
    payload: {
        handoff: Handoff;
    };
} | {
    v: 1;
    seq_global: number;
    at: string;
    kind: 'host_action_added';
    payload: {
        handoff_id: string;
        action: HandoffAction;
    };
} | {
    v: 1;
    seq_global: number;
    at: string;
    kind: 'disposition_recorded';
    payload: {
        handoff_id: string;
        disposition: StoredDisposition;
    };
} | {
    v: 1;
    seq_global: number;
    at: string;
    kind: 'receipt_recorded';
    payload: {
        handoff_id: string;
        receipt: StoredReceipt;
    };
} | {
    v: 1;
    seq_global: number;
    at: string;
    kind: 'human_assignment_created';
    payload: {
        handoff_id: string;
        assignment: StoredAssignment;
    };
} | {
    v: 1;
    seq_global: number;
    at: string;
    kind: 'human_assignment_closed';
    payload: {
        handoff_id: string;
        closure: StoredClosure;
    };
};
export interface CommittedLog {
    events: HandoffEvent[];
    /** Bytes past the last committed boundary (an uncommitted torn tail). */
    tornBytes: number;
    /** Byte offset of the end of the last committed line. */
    committedBytes: number;
}
/** Read only the committed prefix of the log. Never modifies the file. */
export declare function readCommittedLog(path: string): CommittedLog;
export declare class HandoffLog {
    private readonly path;
    private constructor();
    /**
     * Open the log for appending. A torn tail is truncated (repaired)
     * before the log accepts writes; corruption of a complete line
     * throws and leaves the file untouched.
     */
    static open(path: string, onDiagnostic?: (msg: string) => void): {
        log: HandoffLog;
        committed: CommittedLog;
    };
    append(event: HandoffEvent): void;
}
