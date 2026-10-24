import { HandoffLog, type HandoffEvent } from './handoff-log.js';
import { PersistenceHealth } from './health.js';
import { StateLock } from './state-dir.js';
import { FileCheckpointStore, FileJobStore, FileQuotaStore } from './stores.js';
export interface DurableState {
    dir: string;
    health: PersistenceHealth;
    lock: StateLock;
    quotaStore: FileQuotaStore;
    jobStore: FileJobStore;
    checkpointStore: FileCheckpointStore;
    handoffLog: HandoffLog;
    handoffEvents: HandoffEvent[];
}
export declare function openDurableState(onDiagnostic?: (msg: string) => void): DurableState;
