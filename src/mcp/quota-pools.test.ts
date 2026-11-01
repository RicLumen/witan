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
import { validateConfig } from '../config/loader.js';
import type { WitanConfig } from '../config/types.js';
import type { Checkpoint } from '../deliberation/checkpoint.js';
import { deliberate } from '../deliberation/protocol.js';
import { QuotaLedger } from '../deliberation/scheduler.js';
import { deliberateV2 } from '../consensus/protocol.js';
import { FileJobStore } from '../persistence/stores.js';
import { MockProvider } from '../providers/mock.js';
import { jobToResult, JobManager, type Job } from './jobs.js';

const roundTrip = (cp: Checkpoint): Checkpoint =>
  JSON.parse(JSON.stringify(cp)) as Checkpoint;

function memStores() {
  let jobs: Job[] = [];
  let cps: Checkpoint[] = [];
  return {
    jobStore: {
      load: () => jobs,
      save: (next: Job[]) => { jobs = next; },
    },
    checkpointStore: {
      load: () => cps,
      save: (next: Checkpoint[]) => { cps = next; },
      delete: (id: string) => { cps = cps.filter((c) => c.job_id !== id); },
    },
  };
}

// Resume-gap fixtures (astra round 2 P2): participants carry quotas but
// NO quota_group at freeze time; the resume config adds group 'new'.
const poolAlice = {
  billing_type: 'subscription' as const,
  remaining: 42, remaining_unit: 'requests', remaining_source: 'manual' as const,
  remaining_observed_at: '2026-10-28T00:00:00.000Z',
};
const poolBob = {
  billing_type: 'subscription' as const,
  remaining: 7, remaining_unit: 'requests', remaining_source: 'upstream' as const,
  remaining_observed_at: '2026-10-28T01:00:00.000Z',
};
const poolCarol = {
  billing_type: 'subscription' as const,
  remaining: 11, remaining_unit: 'requests', remaining_source: 'upstream' as const,
  remaining_observed_at: '2026-10-28T02:00:00.000Z',
};

async function captureV1Ungrouped(jobId: string): Promise<Checkpoint> {
  const captured = new Map<string, Checkpoint>();
  const mocks: Record<string, MockProvider> = {
    alice: new MockProvider('alice'),
    bob: new MockProvider('bob'),
  };
  await deliberate('resume me', {
    version: 1,
    participants: {
      alice: { transport: 'mock', quota: { ...poolAlice } },
      bob: { transport: 'mock', quota: { ...poolBob } },
    },
    roles: { deliberators: ['alice', 'bob'], decider: 'bob', summarizer: 'bob', verifier: 'alice' },
    deliberation: { max_rounds: 1 },
  }, {
    createProvider: (id: string) => mocks[id],
    checkpointJobId: jobId,
    onCheckpoint: (cp) => { captured.set(cp.phase, roundTrip(cp)); },
  });
  const cp = captured.get('round:1');
  if (!cp) throw new Error(`v1 capture produced no round:1 checkpoint (got ${[...captured.keys()].join(',')})`);
  return cp;
}

async function captureV2Ungrouped(jobId: string): Promise<Checkpoint> {
  const captured = new Map<string, Checkpoint>();
  const proposal = '```json\n' + JSON.stringify({
    direction: 'cache-first',
    proposal: 'cache-first 的详细方案正文。',
    goal: '降低系统 P99 延迟',
    constraints: ['不丢失数据'],
    key_actions: ['部署', '验证'],
    numeric_conditions: ['TTL=60s'],
    applies_when: '读多写少',
    not_applies_when: '强一致场景',
    confidence: 'high',
    key_risks: [{ text: '缓存击穿', severity: 'major' }],
    summary: 'cache-first 摘要。',
  }) + '\n```';
  const mocks: Record<string, MockProvider> = {
    alice: new MockProvider('alice', [proposal]),
    bob: new MockProvider('bob', [proposal]),
    carol: new MockProvider('carol', [proposal]),
  };
  await deliberateV2('resume me v2', {
    version: 1,
    participants: {
      alice: { transport: 'mock', quota: { ...poolAlice } },
      bob: { transport: 'mock', quota: { ...poolBob } },
      carol: { transport: 'mock', quota: { ...poolCarol } },
    },
    roles: { deliberators: ['alice', 'bob', 'carol'], decider: 'carol', summarizer: 'carol', verifier: 'bob' },
    consensus_v2: { K_select: 1, confirm_window_ms: 5000 },
  } as WitanConfig, {
    createProvider: (id: string) => mocks[id],
    checkpointJobId: jobId,
    onCheckpoint: (cp) => { captured.set(cp.phase, roundTrip(cp)); },
  });
  const cp = captured.get('phase1');
  if (!cp) throw new Error(`v2 capture produced no phase1 checkpoint (got ${[...captured.keys()].join(',')})`);
  return cp;
}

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

it('does not project pool_state verified (UAA-L08)', async () => {
  const rejected = config();
  rejected.participants.a.quota = { ...poolA, pool_state: 'verified' as never };
  rejected.participants.b.quota = { ...poolA, pool_state: 'verified' as never };
  expect(() => validateConfig(rejected)).toThrow(/UAA-L08/);

  const manager = new JobManager(() => rejected);
  const failed = manager.start({ question: 'q', effort: 'quick' });
  await until(() => !['running', 'timeout'].includes(failed.status));
  expect(failed.status).toBe('failed');
  expect(failed.error).toMatch(/UAA-L08/);
  expect(failed.quota_pools).toBeUndefined();
  expect(jobToResult(failed).quota_pools).toBeNull();
  await manager.shutdown();

  const legacy: Job = {
    id: 'witan-legacy-verified', status: 'partial', startedAt: '2026-10-28T00:00:00.000Z',
    progress: [],
    quota_pools: { 'group:g': { billing_type: 'subscription', pool_state: 'verified' as never, remaining: 3, window: 'weekly' } },
  };
  const projected = jobToResult(legacy).quota_pools as Record<string, { pool_state?: string; remaining?: number; window?: string }>;
  expect(projected['group:g']).toEqual({ billing_type: 'subscription', pool_state: 'declared', remaining: 3, window: 'weekly' });
  expect(JSON.stringify(projected)).not.toContain('verified');

  const directory = mkdtempSync(join(tmpdir(), 'witan-quota-pools-verified-'));
  try {
    const path = join(directory, 'jobs.json');
    new FileJobStore(path).save([legacy]);
    const [restored] = new FileJobStore(path).load();
    expect(restored.quota_pools?.['group:g']).toEqual({
      billing_type: 'subscription', pool_state: 'declared', remaining: 3, window: 'weekly',
    });
    expect(JSON.stringify(jobToResult(restored).quota_pools)).not.toContain('verified');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  const accepted = config();
  accepted.participants.a.quota = { ...poolA, pool_state: 'declared' };
  accepted.participants.b.quota = { ...poolA, pool_state: 'declared' };
  accepted.participants.c.quota = { ...poolC, pool_state: 'unknown' };
  expect(() => validateConfig(accepted)).not.toThrow();
  const live = new JobManager(() => accepted);
  const job = live.start({ question: 'q', effort: 'quick' });
  await until(() => !['running', 'timeout'].includes(job.status));
  expect(['completed', 'partial', 'blocked']).toContain(job.status);
  expect(job.quota_pools).toEqual({
    'group:account': { ...poolA, pool_state: 'declared' },
    'participant:c': { ...poolC, pool_state: 'unknown' },
  });
  expect(JSON.stringify(jobToResult(job).quota_pools)).not.toContain('verified');
  await live.shutdown();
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
  // Direct proof of zero settle-time config reads (astra round 2 note):
  // preparation is the only read; a second read would have thrown.
  expect(calls).toBe(1);
  await manager.shutdown();
});

it('regression (astra round 2 P2): resume of a frozen-ungrouped roster must not bill a group added later (v1)', async () => {
  const cp = await captureV1Ungrouped('witan-quota-resume-v1');
  const stores = memStores();
  stores.checkpointStore.save([cp]);
  const ledger = new QuotaLedger();
  // Same-group agreement (loader rule): the resume config gives both
  // participants the identical quota under the new group.
  const resumeCfg: WitanConfig = {
    version: 1,
    participants: {
      alice: { transport: 'mock', quota_group: 'new', quota: { ...poolAlice } },
      bob: { transport: 'mock', quota_group: 'new', quota: { ...poolAlice } },
    },
    roles: { deliberators: ['alice', 'bob'], decider: 'bob', summarizer: 'bob', verifier: 'alice' },
    deliberation: { max_rounds: 1 },
  };
  const manager = new JobManager(() => resumeCfg, { ...stores, ledger });
  try {
    const job = manager.resume({ job_id: 'witan-quota-resume-v1' });
    await until(() => !['running', 'timeout'].includes(job.status), 30000);
    expect(['completed', 'partial', 'blocked']).toContain(job.status);
    // Frozen-ungrouped stays ungrouped: billing AND capture follow the
    // participant keys, never the group the current config added.
    expect(ledger.poolObservation('group:new')).toBeUndefined();
    expect(job.quota_pools).toEqual({ 'participant:alice': poolAlice, 'participant:bob': poolBob });
    expect(jobToResult(job).quota_pools).toEqual({ 'participant:alice': poolAlice, 'participant:bob': poolBob });
  } finally {
    await manager.shutdown();
  }
}, 60000);

it('regression (astra round 2 P2): resume of a frozen-ungrouped roster must not bill a group added later (v2)', async () => {
  const cp = await captureV2Ungrouped('witan-quota-resume-v2');
  const stores = memStores();
  stores.checkpointStore.save([cp]);
  const ledger = new QuotaLedger();
  const resumeCfg: WitanConfig = {
    version: 1,
    participants: {
      alice: { transport: 'mock', quota_group: 'new', quota: { ...poolAlice } },
      bob: { transport: 'mock', quota_group: 'new', quota: { ...poolAlice } },
      carol: { transport: 'mock', quota_group: 'new', quota: { ...poolAlice } },
    },
    roles: { deliberators: ['alice', 'bob', 'carol'], decider: 'carol', summarizer: 'carol', verifier: 'bob' },
    consensus_v2: { K_select: 1, confirm_window_ms: 5000 },
  } as WitanConfig;
  const manager = new JobManager(() => resumeCfg, { ...stores, ledger });
  try {
    const job = manager.resume({ job_id: 'witan-quota-resume-v2' });
    await until(() => !['running', 'timeout'].includes(job.status), 30000);
    expect(['completed', 'partial', 'blocked']).toContain(job.status);
    expect(ledger.poolObservation('group:new')).toBeUndefined();
    expect(job.quota_pools).toEqual({ 'participant:alice': poolAlice, 'participant:bob': poolBob, 'participant:carol': poolCarol });
    expect(jobToResult(job).quota_pools).toEqual({ 'participant:alice': poolAlice, 'participant:bob': poolBob, 'participant:carol': poolCarol });
  } finally {
    await manager.shutdown();
  }
}, 60000);

it('regression (astra round 2 note): set-once holds with keys present, and for an empty snapshot', async () => {
  const manager = new JobManager(config);
  const job = manager.start({ question: 'q', effort: 'quick' });
  await until(() => !['running', 'timeout'].includes(job.status));
  expect(job.quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
  const backdoor = manager as unknown as {
    ledger: { acquire: (key: string, quota: Record<string, unknown>) => Promise<void>; poolObservation: (key: string) => { remaining?: number } | undefined };
    settleJob: (job: Job) => void;
    settlePoolKeys: Map<string, string[]>;
  };
  // Keys-present ??=: re-inject the frozen list, move the ledger, settle
  // again — the first snapshot must survive.
  backdoor.settlePoolKeys.set(job.id, ['group:account', 'participant:c']);
  await backdoor.ledger.acquire('group:account', {
    billing_type: 'subscription', remaining: 999, remaining_unit: 'requests',
    remaining_source: 'manual', remaining_observed_at: '2026-10-29T00:00:00.000Z',
  });
  expect(backdoor.ledger.poolObservation('group:account')?.remaining).toBe(999);
  backdoor.settleJob(job);
  expect(job.quota_pools).toEqual({ 'group:account': poolA, 'participant:c': poolC });
  // Empty snapshot set-once: a terminal job with no observations
  // captures {}, and a later observation must not fill it in.
  const empty: Job = { id: 'witan-empty', status: 'partial', startedAt: '2026-10-28T00:00:00.000Z', progress: [] };
  backdoor.settlePoolKeys.set(empty.id, ['participant:ghost']);
  backdoor.settleJob(empty);
  expect(empty.quota_pools).toEqual({});
  await backdoor.ledger.acquire('participant:ghost', {
    billing_type: 'subscription', remaining: 5, remaining_unit: 'requests',
    remaining_source: 'manual', remaining_observed_at: '2026-10-29T00:00:00.000Z',
  });
  backdoor.settleJob(empty);
  expect(empty.quota_pools).toEqual({});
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
