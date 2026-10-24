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
import { JobManager, type Job } from './jobs.js';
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

describe('shutdown pause (item 4 slice 3)', () => {
  /** A live job mid-phase, without depending on real engine timing. */
  function fakeRunningJob(
    manager: JobManager,
    id: string,
    holder?: { current: import('../deliberation/checkpoint.js').PendingStage | undefined },
  ): void {
    const job: Job = { id, status: 'running', startedAt: new Date().toISOString(), progress: [] };
    manager['jobs'].set(id, job);
    manager['controllers'].set(id, new AbortController());
    manager['tasks'].set(id, new Promise(() => {}));
    if (holder) manager['pendingHolders'].set(id, holder);
  }

  it('flushes pending into the boundary checkpoint and never fails the job', async () => {
    const cp = await captureV1Checkpoint('witan-pause-1');
    const stores = memStores();
    // Pin updated_at to an old value so the flush's bump is observable
    // even when capture and flush land in the same millisecond.
    stores.checkpointStore.save([{ ...cp, updated_at: '2000-01-01T00:00:00.000Z' }]);
    const manager = new JobManager(v1Config, stores);
    try {
      fakeRunningJob(manager, 'witan-pause-1', {
        current: { phase: 'round:2', responses: { alice: { ok: true, text: 'alice round2' } } },
      });
      await manager.shutdown(50);
      // Not failed, no terminal record persisted...
      expect(manager.get('witan-pause-1')?.status).toBe('running');
      expect(stores.jobStore.load()).toEqual([]);
      // ...and the stored checkpoint now carries the pending.
      const stored = stores._getCps().find((c) => c.job_id === 'witan-pause-1')!;
      expect(stored.phase).toBe('round:1');
      expect(stored.pending).toEqual({
        phase: 'round:2',
        responses: { alice: { ok: true, text: 'alice round2' } },
      });
      expect(stored.updated_at).not.toBe('2000-01-01T00:00:00.000Z');
    } finally {
      await manager.shutdown();
    }
  }, 30000);

  it('flushes v2 phase-2 pending (incl. label maps) and never fails the job', async () => {
    const cp = await captureV2Checkpoint('witan-pause-v2');
    const stores = memStores();
    stores.checkpointStore.save([{ ...cp, updated_at: '2000-01-01T00:00:00.000Z' }]);
    const manager = new JobManager(v2Config, stores);
    try {
      fakeRunningJob(manager, 'witan-pause-v2', {
        current: {
          phase: 'phase2',
          responses: { 'phase2:alice': { ok: true, text: 'ballot-a' } },
          labelMaps: { alice: { A: 'p-01', B: 'p-02' } },
        },
      });
      await manager.shutdown(50);
      // Not failed, no terminal record persisted...
      expect(manager.get('witan-pause-v2')?.status).toBe('running');
      expect(stores.jobStore.load()).toEqual([]);
      // ...and the stored checkpoint now carries the pending, maps included.
      const stored = stores._getCps().find((c) => c.job_id === 'witan-pause-v2')!;
      expect(stored.phase).toBe('phase1');
      expect(stored.pending).toEqual({
        phase: 'phase2',
        responses: { 'phase2:alice': { ok: true, text: 'ballot-a' } },
        labelMaps: { alice: { A: 'p-01', B: 'p-02' } },
      });
      expect(stored.updated_at).not.toBe('2000-01-01T00:00:00.000Z');
    } finally {
      await manager.shutdown();
    }
  }, 30000);

  it('leaves a boundary checkpoint untouched when nothing is in flight', async () => {
    const cp = await captureV1Checkpoint('witan-pause-2');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const manager = new JobManager(v1Config, stores);
    try {
      fakeRunningJob(manager, 'witan-pause-2');
      await manager.shutdown(50);
      const stored = stores._getCps().find((c) => c.job_id === 'witan-pause-2')!;
      expect(stored.pending).toBeUndefined();
      expect(stored.updated_at).toBe(cp.updated_at);
    } finally {
      await manager.shutdown();
    }
  }, 30000);

  it('a paused job shows checkpointed after restart and resumes to terminal', async () => {
    const cp = await captureV1Checkpoint('witan-pause-3');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const manager = new JobManager(v1Config, stores);
    try {
      fakeRunningJob(manager, 'witan-pause-3', {
        current: { phase: 'round:2', responses: { alice: { ok: true, text: 'alice round2' } } },
      });
      await manager.shutdown(50);
      // Simulate restart: a fresh manager over the same stores.
      const manager2 = new JobManager(v1Config, stores);
      try {
        expect(manager2.get('witan-pause-3')).toBeUndefined();
        const view = manager2.checkpointedView('witan-pause-3');
        expect(view?.status).toBe('checkpointed');
        expect(view?.phase).toBe('round:1');
        const resumed = manager2.resume({ job_id: 'witan-pause-3' });
        await waitTerminal(resumed);
        expect(['completed', 'partial', 'blocked']).toContain(resumed.status);
        expect(stores._getCps().some((c) => c.job_id === 'witan-pause-3')).toBe(false);
      } finally {
        await manager2.shutdown();
      }
    } finally {
      await manager.shutdown();
    }
  }, 60000);
});

describe('review-round-1 fixes (item 4 slice 3)', () => {
  /** Local copy: the shutdown-pause describe's helper is scoped there. */
  function fakeRunningJob(
    manager: JobManager,
    id: string,
    holder?: { current: import('../deliberation/checkpoint.js').PendingStage | undefined },
  ): void {
    const job: Job = { id, status: 'running', startedAt: new Date().toISOString(), progress: [] };
    manager['jobs'].set(id, job);
    manager['controllers'].set(id, new AbortController());
    manager['tasks'].set(id, new Promise(() => {}));
    if (holder) manager['pendingHolders'].set(id, holder);
  }

  it('resume preparation failure releases occupancy and keeps the checkpoint', async () => {
    const cp = await captureV1Checkpoint('witan-prep-fail');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const manager = new JobManager(() => { throw new Error('config boom'); }, stores);
    try {
      const job = manager.resume({ job_id: 'witan-prep-fail' });
      expect(job.status).toBe('running');
      // Wait for the async runResume task to settle (trackTask's
      // finally drops it); the prep failure itself must not settle
      // the job as terminal.
      await vi.waitFor(() => {
        if (manager['tasks'].has('witan-prep-fail')) throw new Error('task still running');
      }, { timeout: 10000, interval: 5 });
      expect(manager.get('witan-prep-fail')).toBeUndefined();
      expect(stores._getCps().some((c) => c.job_id === 'witan-prep-fail')).toBe(true);
      expect(manager.checkpointedView('witan-prep-fail')?.status).toBe('checkpointed');
      expect(stores.jobStore.load()).toEqual([]);
    } finally {
      await manager.shutdown();
    }
  }, 30000);

  it('trackTask never overwrites a pause-marked job', async () => {
    const stores = memStores();
    const manager = new JobManager(v1Config, stores);
    try {
      const job: Job = { id: 'witan-pause-guard', status: 'running', startedAt: new Date().toISOString(), progress: ['paused for resume'] };
      manager['jobs'].set(job.id, job);
      manager['trackTask'](job, Promise.reject(new Error('teardown boom')));
      await new Promise((r) => setTimeout(r, 50));
      expect(manager.get('witan-pause-guard')?.status).toBe('running');
      expect(stores.jobStore.load()).toEqual([]);
      expect(manager['tasks'].has('witan-pause-guard')).toBe(false);
    } finally {
      await manager.shutdown();
    }
  }, 30000);

  it('pause flush seeds calls_made from the live scheduler, falling back to the boundary count', async () => {
    const { QuotaScheduler } = await import('../deliberation/scheduler.js');
    const cp = await captureV1Checkpoint('witan-calls-made');
    const stores = memStores();
    stores.checkpointStore.save([{ ...cp, calls_made: 3 }]);
    const manager = new JobManager(v1Config, stores);
    try {
      fakeRunningJob(manager, 'witan-calls-made', {
        current: { phase: 'round:2', responses: { alice: { ok: true, text: 'alice round2' } } },
      });
      // Live scheduler total: boundary 3 + 4 in-phase attempts.
      manager['schedulers'].set(
        'witan-calls-made',
        new QuotaScheduler(200, manager['ledger'], { initialCallsMade: 7 }),
      );
      await manager.shutdown(50);
      const stored = stores._getCps().find((c) => c.job_id === 'witan-calls-made')!;
      expect(stored.calls_made).toBe(7);
    } finally {
      await manager.shutdown();
    }
    // Fallback: no registered scheduler → boundary count stands.
    const cp2 = await captureV1Checkpoint('witan-calls-made-2');
    const stores2 = memStores();
    stores2.checkpointStore.save([{ ...cp2, calls_made: 3 }]);
    const manager2 = new JobManager(v1Config, stores2);
    try {
      fakeRunningJob(manager2, 'witan-calls-made-2', {
        current: { phase: 'round:2', responses: { alice: { ok: true, text: 'alice round2' } } },
      });
      await manager2.shutdown(50);
      const stored2 = stores2._getCps().find((c) => c.job_id === 'witan-calls-made-2')!;
      expect(stored2.calls_made).toBe(3);
    } finally {
      await manager2.shutdown();
    }
  }, 30000);

  it('a flush failure does not abort shutdown: aborts still run, error reported after cleanup', async () => {
    const cp = await captureV1Checkpoint('witan-flush-fail');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const throwingStores = {
      ...stores,
      checkpointStore: {
        ...stores.checkpointStore,
        save: () => { throw new Error('disk boom'); },
      },
    };
    const manager = new JobManager(v1Config, throwingStores);
    try {
      fakeRunningJob(manager, 'witan-flush-fail', {
        current: { phase: 'round:2', responses: { alice: { ok: true, text: 'alice round2' } } },
      });
      const controller = manager['controllers'].get('witan-flush-fail')!;
      await expect(manager.shutdown(50)).rejects.toThrow(/disk boom/);
      expect(controller.signal.aborted).toBe(true);
    } finally {
      await manager.shutdown().catch(() => {});
    }
  }, 30000);
});

describe('review-round-2 fixes (item 4 slice 3)', () => {
  function fakeRunningJob(
    manager: JobManager,
    id: string,
    holder?: { current: import('../deliberation/checkpoint.js').PendingStage | undefined },
  ): void {
    const job: Job = { id, status: 'running', startedAt: new Date().toISOString(), progress: [] };
    manager['jobs'].set(id, job);
    manager['controllers'].set(id, new AbortController());
    manager['tasks'].set(id, new Promise(() => {}));
    if (holder) manager['pendingHolders'].set(id, holder);
  }

  it('a flush that throws null still aborts and reports unknown error, never a TypeError', async () => {
    const cp = await captureV1Checkpoint('witan-flush-null');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const throwingStores = {
      ...stores,
      checkpointStore: {
        ...stores.checkpointStore,
        save: () => { throw null; },
      },
    };
    const manager = new JobManager(v1Config, throwingStores);
    try {
      fakeRunningJob(manager, 'witan-flush-null', {
        current: { phase: 'round:2', responses: { alice: { ok: true, text: 'alice round2' } } },
      });
      const controller = manager['controllers'].get('witan-flush-null')!;
      await expect(manager.shutdown(50)).rejects.toThrow(/unknown error/);
      expect(controller.signal.aborted).toBe(true);
    } finally {
      await manager.shutdown().catch(() => {});
    }
  }, 30000);

  it('resume preparation failure also covers invalid config, and retry works after fixing it', async () => {
    const cp = await captureV1Checkpoint('witan-prep-retry');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    // Mutable config source: invalid first (no participants), fixed later.
    let broken = true;
    const getConfig = (): import('../config/types.js').WitanConfig => {
      if (broken) {
        return {
          version: 1,
          participants: {},
          roles: { deliberators: [], decider: '', summarizer: '', verifier: '' },
        } as unknown as import('../config/types.js').WitanConfig;
      }
      return v1Config();
    };
    const manager = new JobManager(getConfig, stores);
    try {
      manager.resume({ job_id: 'witan-prep-retry' });
      await vi.waitFor(() => {
        if (manager['tasks'].has('witan-prep-retry')) throw new Error('task still running');
      }, { timeout: 10000, interval: 5 });
      expect(manager.get('witan-prep-retry')).toBeUndefined();
      expect(stores._getCps().some((c) => c.job_id === 'witan-prep-retry')).toBe(true);
      // Fix the config, retry the same checkpoint: it must run.
      broken = false;
      const resumed = manager.resume({ job_id: 'witan-prep-retry' });
      await waitTerminal(resumed);
      expect(['completed', 'partial', 'blocked']).toContain(resumed.status);
      expect(stores._getCps().some((c) => c.job_id === 'witan-prep-retry')).toBe(false);
    } finally {
      await manager.shutdown();
    }
  }, 60000);

  it('trackTask still fails a non-paused job on teardown throw (pause guard is narrow)', async () => {
    const stores = memStores();
    const manager = new JobManager(v1Config, stores);
    try {
      const job: Job = { id: 'witan-teardown-fail', status: 'running', startedAt: new Date().toISOString(), progress: [] };
      manager['jobs'].set(job.id, job);
      manager['trackTask'](job, Promise.reject(new Error('teardown boom')));
      await new Promise((r) => setTimeout(r, 50));
      expect(manager.get('witan-teardown-fail')?.status).toBe('failed');
      expect(manager.get('witan-teardown-fail')?.error).toBe('teardown boom');
      expect(stores.jobStore.load().some((j) => j.id === 'witan-teardown-fail')).toBe(true);
    } finally {
      await manager.shutdown();
    }
  }, 30000);

  it('pause flush copies a live accumulated scheduler total, not just the seed', async () => {
    const { QuotaScheduler } = await import('../deliberation/scheduler.js');
    const cp = await captureV1Checkpoint('witan-calls-accum');
    const stores = memStores();
    stores.checkpointStore.save([{ ...cp, calls_made: 3 }]);
    const manager = new JobManager(v1Config, stores);
    try {
      fakeRunningJob(manager, 'witan-calls-accum', {
        current: { phase: 'round:2', responses: { alice: { ok: true, text: 'alice round2' } } },
      });
      // Seeded from the boundary, then two real dispatches through the
      // manager's own ledger: the flushed total must be 3 + 2 = 5.
      const scheduler = new QuotaScheduler(200, manager['ledger'], { initialCallsMade: 3 });
      manager['schedulers'].set('witan-calls-accum', scheduler);
      await scheduler.schedule('alice', undefined, async () => 'one');
      await scheduler.schedule('bob', undefined, async () => 'two');
      expect(scheduler.callsMade).toBe(5);
      await manager.shutdown(50);
      const stored = stores._getCps().find((c) => c.job_id === 'witan-calls-accum')!;
      expect(stored.calls_made).toBe(5);
    } finally {
      await manager.shutdown();
    }
  }, 30000);
});

describe('review-round-3 fixes (item 4 slice 3)', () => {
  function fakeRunningJob(
    manager: JobManager,
    id: string,
    holder?: { current: import('../deliberation/checkpoint.js').PendingStage | undefined },
  ): void {
    const job: Job = { id, status: 'running', startedAt: new Date().toISOString(), progress: [] };
    manager['jobs'].set(id, job);
    manager['controllers'].set(id, new AbortController());
    manager['tasks'].set(id, new Promise(() => {}));
    if (holder) manager['pendingHolders'].set(id, holder);
  }

  it('a flush that throws a throwing-Proxy still aborts and reports unknown error', async () => {
    const cp = await captureV1Checkpoint('witan-flush-proxy');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const throwingStores = {
      ...stores,
      checkpointStore: {
        ...stores.checkpointStore,
        save: () => {
          // instanceof itself throws on this value (getPrototypeOf trap).
          throw new Proxy({}, { getPrototypeOf() { throw new Error('prototype boom'); } });
        },
      },
    };
    const manager = new JobManager(v1Config, throwingStores);
    try {
      fakeRunningJob(manager, 'witan-flush-proxy', {
        current: { phase: 'round:2', responses: { alice: { ok: true, text: 'alice round2' } } },
      });
      const controller = manager['controllers'].get('witan-flush-proxy')!;
      await expect(manager.shutdown(50)).rejects.toThrow(/unknown error/);
      expect(controller.signal.aborted).toBe(true);
    } finally {
      await manager.shutdown().catch(() => {});
    }
  }, 30000);

  it('resume seeds the call budget from the flushed checkpoint, end to end', async () => {
    // Stored checkpoint with calls_made edited to 199: the resumed run
    // may dispatch exactly one more call under the 200 cap. If resume
    // ignored the seed (started at 0), the result total would be small.
    const cp = await captureV1Checkpoint('witan-budget-seed');
    const stores = memStores();
    stores.checkpointStore.save([{ ...cp, calls_made: 199 }]);
    const manager = new JobManager(v1Config, stores);
    try {
      const resumed = manager.resume({ job_id: 'witan-budget-seed' });
      await waitTerminal(resumed);
      expect(['completed', 'partial', 'blocked']).toContain(resumed.status);
      expect(resumed.result?.callsMade).toBe(200);
    } finally {
      await manager.shutdown();
    }
    // Control: natural seed → small total.
    const cp2 = await captureV1Checkpoint('witan-budget-seed-ctl');
    const stores2 = memStores();
    stores2.checkpointStore.save([cp2]);
    const manager2 = new JobManager(v1Config, stores2);
    try {
      const resumed2 = manager2.resume({ job_id: 'witan-budget-seed-ctl' });
      await waitTerminal(resumed2);
      expect(['completed', 'partial', 'blocked']).toContain(resumed2.status);
      expect(resumed2.result?.callsMade).toBeLessThan(50);
    } finally {
      await manager2.shutdown();
    }
  }, 60000);
});

describe('review-round-4 fixes (item 4 slice 3)', () => {
  function fakeRunningJob(
    manager: JobManager,
    id: string,
    holder?: { current: import('../deliberation/checkpoint.js').PendingStage | undefined },
  ): void {
    const job: Job = { id, status: 'running', startedAt: new Date().toISOString(), progress: [] };
    manager['jobs'].set(id, job);
    manager['controllers'].set(id, new AbortController());
    manager['tasks'].set(id, new Promise(() => {}));
    if (holder) manager['pendingHolders'].set(id, holder);
  }

  it('flush product resumes with its real count: persisted, dispatched, final', async () => {
    const { QuotaScheduler } = await import('../deliberation/scheduler.js');
    // Capture with max_rounds 2: the round:1 checkpoint's frozen
    // max_rounds must allow a round 2 on resume (the shared helper's
    // max_rounds 1 would skip straight to summarize).
    const v1Config2 = (): import('../config/types.js').WitanConfig => ({
      ...v1Config(),
      deliberation: { max_rounds: 2 },
    });
    const captured = new Map<string, Checkpoint>();
    const capMocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice'),
      bob: new MockProvider('bob'),
    };
    await deliberate('resume me', v1Config2(), {
      createProvider: (id: string) => capMocks[id],
      checkpointJobId: 'witan-chain',
      onCheckpoint: (cp) => { captured.set(cp.phase, JSON.parse(JSON.stringify(cp)) as Checkpoint); },
    });
    const cp = captured.get('round:1');
    if (!cp) throw new Error('no round:1 checkpoint');
    const stores = memStores();
    stores.checkpointStore.save([cp]);
    const manager = new JobManager(v1Config, stores);
    try {
      // Flush half, all real: seed from the boundary, then real
      // dispatches up to 199 through the manager's own ledger.
      const scheduler = new QuotaScheduler(200, manager['ledger'], { initialCallsMade: cp.calls_made });
      manager['schedulers'].set('witan-chain', scheduler);
      fakeRunningJob(manager, 'witan-chain', {
        current: { phase: 'round:2', responses: { alice: { ok: true, text: 'alice round2' } } },
      });
      while (scheduler.callsMade < 199) {
        await scheduler.schedule('alice', undefined, async () => 'x');
      }
      expect(scheduler.callsMade).toBe(199);
      await manager.shutdown(50);
      const stored = stores._getCps().find((c) => c.job_id === 'witan-chain')!;
      expect(stored.calls_made).toBe(199);
      expect(stored.pending?.phase).toBe('round:2');
    } finally {
      await manager.shutdown();
    }
    // Resume half: the ACTUAL flush product, not a hand-written seed.
    // (Config max_rounds is irrelevant here — the frozen 2 governs.)
    const manager2 = new JobManager(v1Config2, stores);
    try {
      // Independent dispatch count: wrap MockProvider.chat (the factory
      // creates fresh instances, so the prototype is the only hook).
      // This counts ACTUAL provider calls, not the reported total —
      // a result-only seed addition would still dispatch 3 times here.
      const chatCalls: string[] = [];
      const origChat = MockProvider.prototype.chat;
      MockProvider.prototype.chat = async function (
        this: MockProvider,
        messages: Parameters<MockProvider['chat']>[0],
        systemPrompt?: Parameters<MockProvider['chat']>[1],
      ) {
        chatCalls.push((this as unknown as { name: string }).name);
        return origChat.call(this, messages, systemPrompt);
      };
      let resumed;
      try {
        resumed = manager2.resume({ job_id: 'witan-chain' });
        await waitTerminal(resumed);
      } finally {
        MockProvider.prototype.chat = origChat;
      }
      expect(['completed', 'partial', 'blocked']).toContain(resumed.status);
      // Final 200 distinguishes the three implementations: unseeded
      // would report only fresh dispatches (3), result-only seed
      // addition would report 199 + 3 = 202, a truly seeded scheduler
      // caps at 200 (exactly one fresh dispatch fit: round-2 bob).
      expect(resumed.result?.callsMade).toBe(200);
      const round2 = resumed.result?.rounds?.find((r) => r.round === 2);
      expect(round2?.responses?.find((x) => x.participant === 'bob')?.ok).toBe(true);
      expect(resumed.result?.stages?.find((s) => s.stage === 'summarize')?.status).toBe('failed');
      // The reviewer's bar (round 5): actual dispatches, not the
      // reported total — exactly one, and it is round-2 bob's.
      expect(chatCalls).toEqual(['bob']);
    } finally {
      await manager2.shutdown();
    }
  }, 60000);

  it('trackTask survives a real scope-teardown AggregateError on a paused job', async () => {
    const { resolveParticipants, withProviderScope } = await import('../providers/factory.js');
    const stores = memStores();
    const manager = new JobManager(v1Config, stores);
    try {
      const job: Job = { id: 'witan-scope-pause', status: 'running', startedAt: new Date().toISOString(), progress: ['paused for resume'] };
      manager['jobs'].set(job.id, job);
      // Real scope path: resolveParticipants registers the provider,
      // onProvider breaks its dispose, teardown throws AggregateError
      // after the body settled — the exact post-settle rejection
      // trackTask's pause guard must survive.
      const task: Promise<void> = withProviderScope(async () => {
        await resolveParticipants(['x'], { x: { transport: 'mock' } }, undefined, {
          onProvider: (p) => {
            p.dispose = async () => { throw new Error('dispose boom'); };
          },
        });
        return 'ok';
      }).then(() => {});
      manager['trackTask'](job, task);
      await new Promise((r) => setTimeout(r, 50));
      expect(manager.get('witan-scope-pause')?.status).toBe('running');
      expect(stores.jobStore.load()).toEqual([]);
      expect(manager['tasks'].has('witan-scope-pause')).toBe(false);
    } finally {
      await manager.shutdown();
    }
  }, 30000);
});
