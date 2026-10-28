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
import { expect, it, vi } from 'vitest';
import type { WitanConfig } from '../config/types.js';
import { FileJobStore } from '../persistence/stores.js';
import { MockProvider } from '../providers/mock.js';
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

it('regression (astra round 1 P2): a mid-run config rewrite cannot drift the capture keys', async () => {
  // The shared config object is mutated on the first provider call:
  // a/b move from group:account to group:renamed. The engine's live
  // quotaOf then acquires group:renamed for later calls, but the
  // settlement capture must still use the preparation-frozen keys.
  const cfg = config();
  const manager = new JobManager(() => cfg);
  const origChat = MockProvider.prototype.chat;
  let mutated = false;
  const spy = vi.spyOn(MockProvider.prototype, 'chat').mockImplementation(async function (this: MockProvider, ...args: Parameters<MockProvider['chat']>) {
    if (!mutated) {
      mutated = true;
      cfg.participants.a.quota_group = 'renamed';
      cfg.participants.b.quota_group = 'renamed';
    }
    return origChat.apply(this, args);
  });
  try {
    const job = manager.start({ question: 'q', effort: 'quick' });
    await until(() => !['running', 'timeout'].includes(job.status));
    expect(mutated).toBe(true);
    expect(job.quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
    // Prove the drift really happened: the ledger DOES hold the new
    // key, and the capture still excluded it.
    const ledger = (manager as unknown as { ledger: { poolObservation: (key: string) => unknown } }).ledger;
    expect(ledger.poolObservation('group:renamed')).toBeDefined();
    expect(jobToResult(job).quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
  } finally {
    spy.mockRestore();
    await manager.shutdown();
  }
});

it('regression (astra round 1 P1): settlement never re-reads config, so a lost config cannot fail the job', async () => {
  let calls = 0;
  const manager = new JobManager(() => {
    calls += 1;
    if (calls > 1) throw new Error('config gone');
    return config();
  });
  const job = manager.start({ question: 'q', effort: 'quick' });
  await until(() => !['running', 'timeout'].includes(job.status));
  expect(['completed', 'partial', 'blocked']).toContain(job.status);
  expect(job.quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
  await manager.shutdown();
});

it('survives a jobs.json round-trip from a real manager settlement', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'witan-quota-pools-real-'));
  try {
    const path = join(directory, 'jobs.json');
    const manager = new JobManager(config, { jobStore: new FileJobStore(path) });
    const job = manager.start({ question: 'q', effort: 'quick' });
    await until(() => !['running', 'timeout'].includes(job.status));
    expect(job.quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
    // The persisted record itself — not just the live object — carries it.
    const [restored] = new FileJobStore(path).load().filter((j) => j.id === job.id);
    expect(restored.quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
    expect(jobToResult(restored).quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
    await manager.shutdown();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('set-once: a late second settle cannot overwrite the captured snapshot', async () => {
  const manager = new JobManager(config);
  const job = manager.start({ question: 'q', effort: 'quick' });
  await until(() => !['running', 'timeout'].includes(job.status));
  expect(job.quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
  const backdoor = manager as unknown as {
    ledger: { acquire: (key: string, quota: Record<string, unknown>) => Promise<void>; poolObservation: (key: string) => { remaining?: number } | undefined };
    settleJob: (job: Job) => void;
  };
  await backdoor.ledger.acquire('group:account', {
    billing_type: 'subscription', remaining: 999, remaining_unit: 'requests',
    remaining_source: 'manual', remaining_observed_at: '2026-10-29T00:00:00.000Z',
  });
  expect(backdoor.ledger.poolObservation('group:account')?.remaining).toBe(999);
  backdoor.settleJob(job);
  expect(job.quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
  await manager.shutdown();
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
