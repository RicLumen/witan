/**
 * Durable startup sequence (spec: docs/architecture/persistence.md):
 * ensure dir → acquire the single-writer lock → validate every state
 * file (versions, handoff history) → repair a torn log tail → serve.
 * Any failure aborts startup with nothing served and the lock
 * released; existing state is never replaced by an empty one.
 */
import { join } from 'node:path';
import { HandoffStore } from '../handoff/store.js';
import { ensureStateDir, tightenFileMode } from './durable-fs.js';
import { HandoffLog, readCommittedLog, type HandoffEvent } from './handoff-log.js';
import { PersistenceHealth } from './health.js';
import { StateLock, resolveStateDir } from './state-dir.js';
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

export function openDurableState(onDiagnostic: (msg: string) => void = () => {}): DurableState {
  const dir = resolveStateDir();
  ensureStateDir(dir);
  const lock = StateLock.acquire(dir);
  try {
    const health = new PersistenceHealth('durable');
    const quotaStore = new FileQuotaStore(join(dir, 'quota.json'), health);
    const jobStore = new FileJobStore(join(dir, 'jobs.json'), health);
    const checkpointStore = new FileCheckpointStore(join(dir, 'checkpoints.json'), health);
    // P2-5: tighten pre-existing state files before serving; a file we
    // did not create may carry loose permissions.
    for (const f of ['quota.json', 'jobs.json', 'checkpoints.json', 'handoffs.jsonl']) tightenFileMode(join(dir, f));
    // Validate everything before serving: quota + jobs + checkpoints
    // parse/version, then the full semantic replay of the handoff history.
    quotaStore.load();
    jobStore.load();
    checkpointStore.load();
    const handoffPath = join(dir, 'handoffs.jsonl');
    // P2-2: the complete history (framing AND semantics) is validated
    // read-only BEFORE HandoffLog.open truncates a torn tail — a
    // semantically corrupt history must fail startup with the file
    // byte-identical, even when a torn tail is present.
    HandoffStore.fromEvents(readCommittedLog(handoffPath).events);
    const { log, committed } = HandoffLog.open(handoffPath, onDiagnostic);
    HandoffStore.fromEvents(committed.events);
    return { dir, health, lock, quotaStore, jobStore, checkpointStore, handoffLog: log, handoffEvents: committed.events };
  } catch (err) {
    lock.release();
    throw err;
  }
}
