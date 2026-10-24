/**
 * Item 4 slice 3 (vertical 1): crash resume through the MCP layer.
 * - v2 jobs checkpoint like v1 (slice 2 left the JobManager wiring out).
 * - resume_deliberation: occupancy before the first async op, explicit
 *   refusals (no checkpoint / running task / terminal job / volatile),
 *   terminal settlement deletes the checkpoint.
 * - deliberation_status serves the checkpointed derived view when no
 *   live job exists but a valid checkpoint does.
 *
 * Checkpoints are captured from real engine runs (JSON round-trip =
 * the FileCheckpointStore path), never hand-built fixtures.
 */
import { describe, it, expect, vi } from 'vitest';
import { JobManager } from './jobs.js';
import { deliberate } from '../deliberation/protocol.js';
import { deliberateV2 } from '../consensus/protocol.js';
import { MockProvider } from '../providers/mock.js';
import type { WitanConfig } from '../config/types.js';
import type { Checkpoint } from '../deliberation/checkpoint.js';

const roundTrip = (cp: Checkpoint): Checkpoint =>
  JSON.parse(JSON.stringify(cp)) as Checkpoint;

function memStores() {
  let jobs: import('./jobs.js').Job[] = [];
  let cps: Checkpoint[] = [];
  return {
    jobStore: {
      load: () => jobs,
      save: (next: import('./jobs.js').Job[]) => { jobs = next; },
    },
    checkpointStore: {
      load: () => cps,
      save: (next: Checkpoint[]) => { cps = next; },
      delete: (id: string) => { cps = cps.filter((c) => c.job_id !== id); },
    },
    _getCps: () => cps,
  };
}

function v1Config(): WitanConfig {
  return {
    version: 1,
    participants: { alice: { transport: 'mock' }, bob: { transport: 'mock' } },
    roles: { deliberators: ['alice', 'bob'], decider: 'bob', summarizer: 'bob', verifier: 'alice' },
    deliberation: { max_rounds: 1 },
  };
}

function v2Config(): WitanConfig {
  return {
    version: 1,
    participants: {
      alice: { transport: 'mock' },
      bob: { transport: 'mock' },
      carol: { transport: 'mock' },
    },
    roles: { deliberators: ['alice', 'bob', 'carol'], decider: 'carol', summarizer: 'carol', verifier: 'bob' },
    consensus_v2: { K_select: 1, confirm_window_ms: 5000 },
  } as WitanConfig;
}

async function captureV1Checkpoint(jobId: string): Promise<Checkpoint> {
  const captured = new Map<string, Checkpoint>();
  const mocks: Record<string, MockProvider> = {
    alice: new MockProvider('alice'),
    bob: new MockProvider('bob'),
  };
  await deliberate('resume me', v1Config(), {
    createProvider: (id: string) => mocks[id],
    checkpointJobId: jobId,
    onCheckpoint: (cp) => { captured.set(cp.phase, roundTrip(cp)); },
  });
  const cp = captured.get('round:1');
  if (!cp) throw new Error(`v1 capture produced no round:1 checkpoint (got ${[...captured.keys()].join(',')})`);
  return cp;
}

const json = (v: unknown) => '```json\n' + JSON.stringify(v) + '\n```';

async function captureV2Checkpoint(jobId: string): Promise<Checkpoint> {
  const captured = new Map<string, Checkpoint>();
  const proposal = json({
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
  });
  const mocks: Record<string, MockProvider> = {
    alice: new MockProvider('alice', [proposal]),
    bob: new MockProvider('bob', [proposal]),
    carol: new MockProvider('carol', [proposal]),
  };
  // Later phases get the same proposal JSON as ballots → invalid ballots
  // → the run blocks deterministically; only the phase1 checkpoint matters.
  await deliberateV2('resume me v2', v2Config(), {
    createProvider: (id: string) => mocks[id],
    checkpointJobId: jobId,
    onCheckpoint: (cp) => { captured.set(cp.phase, roundTrip(cp)); },
  });
  const cp = captured.get('phase1');
  if (!cp) throw new Error(`v2 capture produced no phase1 checkpoint (got ${[...captured.keys()].join(',')})`);
  return cp;
}

async function waitTerminal(job: { finishedAt?: string }): Promise<void> {
  await vi.waitFor(() => {
    if (!job.finishedAt) throw new Error('not finished');
  }, { timeout: 30000, interval: 5 });
}

describe('resume_deliberation + checkpointed view (item 4 slice 3)', () => {
  it('serves the checkpointed view when no live job exists', async () => {
    const cp = await captureV1Checkpoint('witan-view-1');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const manager = new JobManager(v1Config, stores);
    try {
      expect(manager.get('witan-view-1')).toBeUndefined();
      const view = manager.checkpointedView('witan-view-1');
      expect(view).toEqual({
        job_id: 'witan-view-1',
        status: 'checkpointed',
        protocol: 'v1',
        phase: 'round:1',
        updated_at: cp.updated_at,
      });
      expect(manager.checkpointedView('witan-unknown')).toBeUndefined();
    } finally {
      await manager.shutdown();
    }
  }, 60000);

  it('resumes a v1 checkpoint to terminal and deletes the checkpoint on settlement', async () => {
    const cp = await captureV1Checkpoint('witan-resume-v1');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const manager = new JobManager(v1Config, stores);
    try {
      const job = manager.resume({ job_id: 'witan-resume-v1' });
      expect(job.status).toBe('running');
      expect(job.progress[0]).toMatch(/resumed from checkpoint \(v1:round:1\)/);
      await waitTerminal(job);
      expect(['completed', 'partial', 'blocked']).toContain(job.status);
      expect(job.result).toBeDefined();
      // Settlement order: terminal set saved, then checkpoint deleted.
      expect(stores._getCps().some((c) => c.job_id === 'witan-resume-v1')).toBe(false);
      // A second resume hits the terminal-job refusal (not a fresh run):
      // the live terminal record is checked before the checkpoint store.
      expect(() => manager.resume({ job_id: 'witan-resume-v1' })).toThrow(/already partial/);
    } finally {
      await manager.shutdown();
    }
  }, 60000);

  it('resumes a v2 checkpoint to terminal through the same plumbing', async () => {
    const cp = await captureV2Checkpoint('witan-resume-v2');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const manager = new JobManager(v2Config, stores);
    try {
      const job = manager.resume({ job_id: 'witan-resume-v2' });
      expect(job.status).toBe('running');
      await waitTerminal(job);
      expect(['completed', 'partial', 'blocked']).toContain(job.status);
      expect(job.protocol).toBe('v2');
      expect(job.resultV2).toBeDefined();
      expect(stores._getCps().some((c) => c.job_id === 'witan-resume-v2')).toBe(false);
    } finally {
      await manager.shutdown();
    }
  }, 60000);

  it('refuses resume without a checkpoint, with a running task, or for a terminal job', async () => {
    const cp = await captureV1Checkpoint('witan-refuse-1');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const manager = new JobManager(v1Config, stores);
    try {
      expect(() => manager.resume({ job_id: 'witan-nope' })).toThrow(/no checkpoint/);
      expect(() => manager.resume({})).toThrow(/job_id must be a non-empty string/);
      expect(() => manager.resume({ job_id: '  ' })).toThrow(/job_id must be a non-empty string/);
      // Occupancy: the second resume lands while the first task runs.
      manager.resume({ job_id: 'witan-refuse-1' });
      expect(() => manager.resume({ job_id: 'witan-refuse-1' })).toThrow(/already has a running task/);
      const job = manager.get('witan-refuse-1')!;
      await waitTerminal(job);
      // Terminal job + a (stale) checkpoint still refuses: terminal wins.
      stores.checkpointStore.save([cp]);
      expect(() => manager.resume({ job_id: 'witan-refuse-1' })).toThrow(/already .*; only a checkpoint with no live job can resume/);
    } finally {
      await manager.shutdown();
    }
  }, 60000);

  it('refuses resume in volatile mode (no checkpoint store)', async () => {
    const manager = new JobManager(v1Config, {});
    try {
      expect(() => manager.resume({ job_id: 'witan-x' })).toThrow(/volatile/);
      expect(manager.checkpointedView('witan-x')).toBeUndefined();
    } finally {
      await manager.shutdown();
    }
  }, 30000);
});
