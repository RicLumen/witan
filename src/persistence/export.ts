/**
 * `witan state export` (spec: docs/architecture/persistence.md).
 *
 * Read-only and lock-free: it reads the files' current visible
 * content, validated to the last complete record. The consistency
 * label says exactly what it is — a per-file visible snapshot, not a
 * transactional read and not proof of a committed boundary.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HandoffStore } from '../handoff/store.js';
import { readCommittedLog } from './handoff-log.js';
import { resolveStateDir } from './state-dir.js';
import { FileJobStore } from './stores.js';

export interface StateExport {
  export_version: 1;
  exported_at: string;
  consistency: 'per-file visible snapshot';
  max_seq_global: number;
  jobs: unknown[];
  handoffs: unknown[];
}

export function buildStateExport(dir: string = resolveStateDir()): StateExport {
  if (!existsSync(dir)) {
    return {
      export_version: 1,
      exported_at: new Date().toISOString(),
      consistency: 'per-file visible snapshot',
      max_seq_global: 0,
      jobs: [],
      handoffs: [],
    };
  }
  const jobs = new FileJobStore(join(dir, 'jobs.json')).load();
  const { events } = readCommittedLog(join(dir, 'handoffs.jsonl'));
  const store = HandoffStore.fromEvents(events);
  return {
    export_version: 1,
    exported_at: new Date().toISOString(),
    consistency: 'per-file visible snapshot',
    max_seq_global: events.length > 0 ? events[events.length - 1].seq_global : 0,
    jobs: jobs as unknown[],
    handoffs: store.listHandoffs() as unknown[],
  };
}
