/**
 * Durable startup sequence (spec: docs/architecture/persistence.md):
 * ensure dir → acquire the single-writer lock → validate every state
 * file (versions, handoff history) → repair a torn log tail → serve.
 * Any failure aborts startup with nothing served and the lock
 * released; existing state is never replaced by an empty one.
 */
import { join } from 'node:path';
import { HandoffStore } from '../handoff/store.js';
import { ensureStateDir } from './durable-fs.js';
import { HandoffLog, type HandoffEvent } from './handoff-log.js';
import { PersistenceHealth } from './health.js';
import { StateLock, resolveStateDir } from './state-dir.js';
import { FileJobStore, FileQuotaStore } from './stores.js';

export interface DurableState {
  dir: string;
  health: PersistenceHealth;
  lock: StateLock;
  quotaStore: FileQuotaStore;
  jobStore: FileJobStore;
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
    // Validate everything before serving: quota + jobs parse/version,
    // handoff log framing (with torn-tail repair), then the full
    // semantic replay of the handoff history.
    quotaStore.load();
    jobStore.load();
    const { log, committed } = HandoffLog.open(join(dir, 'handoffs.jsonl'), onDiagnostic);
    HandoffStore.fromEvents(committed.events);
    return { dir, health, lock, quotaStore, jobStore, handoffLog: log, handoffEvents: committed.events };
  } catch (err) {
    lock.release();
    throw err;
  }
}
