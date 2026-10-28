/**
 * S4 MCP projection: `quota_pools` is settlement-captured from the shared
 * ledger and projected by jobToResult — null before settlement (or for
 * pre-existing records), {} when settled with nothing observed, and the
 * observed pools otherwise. The field must also survive a jobs.json
 * round-trip, since terminal settlement is what persists it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { WitanConfig } from '../config/types.js';
import { FileJobStore } from '../persistence/stores.js';
import { jobToResult, JobManager, type Job } from './jobs.js';

async function until(predicate: () => boolean, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for job settlement');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const poolA = {
  billing_type: 'subscription' as const,
  remaining: 42, remaining_unit: 'requests', remaining_source: 'manual' as const,
  remaining_observed_at: '2026-10-28T00:00:00.000Z',
};
const poolC = {
  billing_type: 'subscription' as const,
  remaining: 7, remaining_unit: 'requests', remaining_source: 'upstream' as const,
  remaining_observed_at: '2026-10-28T01:00:00.000Z',
};

const config = (): WitanConfig => ({
  version: 1,
  participants: {
    a: { transport: 'mock', quota_group: 'account', quota: { ...poolA } },
    // Same-group participants must agree on pool-descriptive fields (loader rule).
    b: { transport: 'mock', quota_group: 'account', quota: { ...poolA } },
    c: { transport: 'mock', quota: { ...poolC } },
  },
  roles: { deliberators: ['a', 'b', 'c'], summarizer: 'a', verifier: 'a', decider: 'a' },
  deliberation: { max_rounds: 1 },
});

it('captures group + participant pools at settlement and projects them', async () => {
  const manager = new JobManager(config);
  const job = manager.start({ question: 'q', effort: 'quick' });
  await until(() => !['running', 'timeout'].includes(job.status));
  expect(['completed', 'partial', 'blocked', 'failed']).toContain(job.status);
  expect(job.quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
  expect(jobToResult(job).quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
  await manager.shutdown();
});

it('projects null before settlement and for pre-existing records', () => {
  const running: Job = { id: 'witan-running', status: 'running', startedAt: '2026-10-28T00:00:00.000Z', progress: [] };
  expect(jobToResult(running).quota_pools).toBeNull();
  const legacy: Job = { id: 'witan-old', status: 'partial', startedAt: '2026-10-28T00:00:00.000Z', progress: [] };
  expect(jobToResult(legacy).quota_pools).toBeNull();
});

it('survives a jobs.json round-trip', () => {
  const directory = mkdtempSync(join(tmpdir(), 'witan-quota-pools-'));
  try {
    const store = new FileJobStore(join(directory, 'jobs.json'));
    const job: Job = {
      id: 'witan-1', status: 'partial', startedAt: '2026-10-28T00:00:00.000Z',
      progress: [], quota_pools: { 'group:account': poolA },
    };
    store.save([job]);
    const [restored] = new FileJobStore(join(directory, 'jobs.json')).load();
    expect(restored.quota_pools).toEqual({ 'group:account': poolA });
    expect(jobToResult(restored).quota_pools).toEqual({ 'group:account': poolA });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
