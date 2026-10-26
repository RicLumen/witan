/**
 * Acceptance tests for the persistence spec
 * (docs/architecture/persistence.md). All file-backed tests run
 * against real temporary directories — no mocked filesystem.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobManager, jobToResult, type Job } from '../mcp/jobs.js';
import { dispatchToolCall, toolErrorPayload } from '../mcp/server.js';
import { MockProvider } from '../providers/mock.js';
import { buildHandoffTools } from '../handoff/tools.js';
import { QuotaLedger, QuotaExceededError, type QuotaPersistence } from '../deliberation/scheduler.js';
import { HandoffStore } from '../handoff/store.js';
import type { WitanConfig } from '../config/types.js';
import { PersistenceError, PersistenceHealth } from './health.js';
import { FileCheckpointStore, FileJobStore, FileQuotaStore, type QuotaSnapshot } from './stores.js';
import type { Checkpoint } from '../deliberation/checkpoint.js';
import { SUMMARIZER_PROMPT } from '../deliberation/prompts.js';
import { ensureStateDir } from './durable-fs.js';
import { HandoffLog, readCommittedLog, type HandoffEvent } from './handoff-log.js';
import { StateLock } from './state-dir.js';
import { openDurableState } from './bootstrap.js';
import { buildStateExport } from './export.js';

let dir: string;
// Several groups point WITAN_STATE_DIR at the per-test temp dir; restore
// the ambient value after every test so no group leaks it into the next.
const savedEnv = process.env.WITAN_STATE_DIR;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'witan-persist-')); });
afterEach(() => {
  if (savedEnv === undefined) delete process.env.WITAN_STATE_DIR;
  else process.env.WITAN_STATE_DIR = savedEnv;
  rmSync(dir, { recursive: true, force: true });
});

const mockConfig = (): WitanConfig => ({
  version: 1,
  participants: { a: { transport: 'mock' } },
  roles: { deliberators: ['a'], summarizer: 'a', verifier: 'a', decider: 'a' },
  deliberation: { max_rounds: 1 },
});

async function waitTerminal(manager: JobManager, id: string): Promise<Job> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const job = manager.get(id);
    if (job && ['completed', 'partial', 'blocked', 'failed'].includes(job.status)) return job;
    if (Date.now() > deadline) throw new Error('job did not reach a terminal state');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function waitForStatus(manager: JobManager, id: string, status: string): Promise<Job> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const job = manager.get(id);
    if (job && job.status === status) return job;
    if (Date.now() > deadline) throw new Error(`job did not reach status ${status}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Complete v1 engine state consistent with a phase (rounds length follows the boundary). */
function v1State(phase: string, maxRounds: number): unknown {
  const n = phase === 'preflight' ? 0 : phase.startsWith('round:') ? Number(phase.slice('round:'.length)) : maxRounds;
  return {
    rounds: Array.from({ length: n }, (_, i) => ({ round: i + 1, blind: i === 0, responses: [{ participant: 'a', ok: true, text: 'x' }] })),
    summaryMarkdown: '',
    summaryStatus: phase === 'summarize' || phase === 'verify' ? 'ok' : 'skipped',
    verification: phase === 'verify' ? { status: 'passed', verifier: 'a', issues: [], verifiedConclusion: '', rawText: '' } : null,
    stages: [],
    parseErrors: [],
    degraded: [],
    startedAt: 't0',
  };
}

function v1Job(id: string): Job {
  return {
    id,
    status: 'completed',
    startedAt: '2026-10-22T00:00:00.000Z',
    progress: [],
    result: {
      status: 'completed',
      actionItems: [
        { id: 'action-1', title: 'Do it', detail: 'Details', owner: 'executor', verification: 'Check' },
      ],
    } as unknown as Job['result'],
  } as Job;
}

/** In-memory quota persistence stub recording every saved snapshot. */
class StubQuotaStore implements QuotaPersistence {
  last?: QuotaSnapshot;
  saves = 0;
  failOnSave = -1; // 1-based save call number to fail; -1 = never
  load(): QuotaSnapshot | undefined { return this.last; }
  save(s: QuotaSnapshot): void {
    this.saves++;
    if (this.saves === this.failOnSave) throw new Error('disk full (injected)');
    this.last = structuredClone(s);
  }
}

describe('snapshot stores: version gates and corruption', () => {
  it('jobs roundtrip; newer schema_version and corrupt JSON are hard failures', () => {
    const path = join(dir, 'jobs.json');
    const store = new FileJobStore(path);
    expect(store.load()).toEqual([]);
    store.save([v1Job('j1')]);
    expect(store.load().map((j) => j.id)).toEqual(['j1']);

    writeFileSync(path, JSON.stringify({ schema_version: 99, jobs: [] }));
    expect(() => store.load()).toThrow(/schema_version 99/);
    writeFileSync(path, '{not json');
    expect(() => store.load()).toThrow(/corrupt state file/);
    writeFileSync(path, JSON.stringify({ schema_version: 1, jobs: [{ id: 'x', status: 'running', startedAt: 't', progress: [] }] }));
    expect(() => store.load()).toThrow(/not a terminal job record/);
  });

  it('quota roundtrip; malformed snapshot shapes are rejected', () => {
    const path = join(dir, 'quota.json');
    const store = new FileQuotaStore(path);
    expect(store.load()).toBeUndefined();
    const snap: QuotaSnapshot = {
      schema_version: 1,
      day_counts: { 'participant:a': { day: '2026-10-22', count: 3 } },
      limits: { 'participant:a': { rpd: 5 } },
      pools: {},
      last_call_at: { 'participant:a': 123 },
      cooldown_until: {},
    };
    store.save(snap);
    expect(store.load()).toEqual(snap);
    writeFileSync(path, JSON.stringify({ ...snap, day_counts: { k: { day: 5, count: 'x' } } }));
    expect(() => store.load()).toThrow(/corrupt state file/);
  });
});

describe('state lock', () => {
  it('excludes a second holder, reports the pid, and releases cleanly', () => {
    const lock = StateLock.acquire(dir);
    expect(existsSync(join(dir, 'lock'))).toBe(true);
    expect(() => StateLock.acquire(dir)).toThrow(/locked by pid \d+/);
    lock.release();
    expect(existsSync(join(dir, 'lock'))).toBe(false);
    const again = StateLock.acquire(dir);
    again.release();
  });

  it('P2-6: a lock held by another OS process blocks acquire; it is usable after that process dies', async () => {
    // Genuine cross-process competition: a child acquires the lock and
    // holds it; this process must be refused with the holder's pid.
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
    const script = join(dir, 'lock-holder.mts');
    writeFileSync(script, `
      import { StateLock } from ${JSON.stringify(join(repoRoot, 'src/persistence/state-dir.ts'))};
      StateLock.acquire(${JSON.stringify(dir)});
      console.log('holding ' + process.pid);
      setInterval(() => {}, 1000);
    `);
    const child = spawn(process.execPath, ['--import', 'tsx', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let out = '';
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('lock holder never started')), 15000);
        child.stdout!.on('data', (d) => {
          out += String(d);
          if (out.includes('holding')) { clearTimeout(timer); resolve(); }
        });
        child.on('error', reject);
      });
      expect(() => StateLock.acquire(dir)).toThrow(/locked by pid \d+/);
    } finally {
      // The holder dies without releasing: the operator removes the
      // stale lock after confirming the process is gone (the
      // documented recovery path), then the lock is usable here.
      child.kill('SIGKILL');
      await new Promise((r) => child.on('close', r));
      rmSync(join(dir, 'lock'), { force: true });
    }
    // After stale-lock removal the lock is usable here.
    const lock = StateLock.acquire(dir);
    lock.release();
    expect(existsSync(join(dir, 'lock'))).toBe(false);
  }, 30000);
});

describe('quota persistence (acceptance 3)', () => {
  it('RPD count survives a ledger restart', async () => {
    const store = new FileQuotaStore(join(dir, 'quota.json'));
    const key = 'participant:a';
    const first = new QuotaLedger({ persistence: store });
    await first.acquire(key, { rpd: 2 });
    await first.acquire(key, { rpd: 2 });
    await expect(first.acquire(key, { rpd: 2 })).rejects.toBeInstanceOf(QuotaExceededError);

    const second = new QuotaLedger({ persistence: store });
    await expect(second.acquire(key, { rpd: 2 })).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it('a failed charge write blocks dispatch and rolls the count back', async () => {
    const stub = new StubQuotaStore();
    stub.failOnSave = 2; // save #1 = learned limit, save #2 = the charge
    const ledger = new QuotaLedger({ persistence: stub });
    let dispatched = 0;
    await expect(ledger.acquire('k', { rpd: 1 }, undefined, () => { dispatched++; }))
      .rejects.toThrow(/disk full/);
    expect(dispatched).toBe(0);
    // Healed: the rolled-back count leaves room for exactly one call.
    await ledger.acquire('k', { rpd: 1 }, undefined, () => { dispatched++; });
    expect(dispatched).toBe(1);
    expect(stub.last?.day_counts['k']?.count).toBe(1);
    await expect(ledger.acquire('k', { rpd: 1 })).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it('a charge whose persistence crosses midnight is re-accounted to the dispatch day', async () => {
    let now = new Date('2026-10-22T23:59:59.000Z');
    const stub = new StubQuotaStore();
    const baseSave = stub.save.bind(stub);
    stub.save = (s: QuotaSnapshot) => {
      baseSave(s);
      if (stub.saves === 2) now = new Date('2026-10-23T00:00:01.000Z'); // charge write crosses midnight
    };
    const ledger = new QuotaLedger({ persistence: stub, now: () => now });
    let dispatched = 0;
    await ledger.acquire('k', { rpd: 5 }, undefined, () => { dispatched++; });
    expect(dispatched).toBe(1);
    expect(stub.last?.day_counts['k']).toEqual({ day: '2026-10-23', count: 1 });
  });

  it('tightened limits persist at learn time; a failed tightening write blocks the acquire', async () => {
    const store = new FileQuotaStore(join(dir, 'quota.json'));
    const a = new QuotaLedger({ persistence: store });
    await a.acquire('k', { rpd: 5 });
    const b = new QuotaLedger({ persistence: store });
    await b.acquire('k', { rpd: 9 }); // looser alias must not loosen
    const onDisk = JSON.parse(readFileSync(join(dir, 'quota.json'), 'utf8')) as QuotaSnapshot;
    expect(onDisk.limits['k']?.rpd).toBe(5);

    const stub = new StubQuotaStore();
    stub.failOnSave = 1;
    const c = new QuotaLedger({ persistence: stub });
    let dispatched = 0;
    await expect(c.acquire('k', { rpd: 5 }, undefined, () => { dispatched++; })).rejects.toThrow(/disk full/);
    expect(dispatched).toBe(0);
  });

  it('a charged-but-undispatched call keeps its charge after restart', async () => {
    const store = new FileQuotaStore(join(dir, 'quota.json'));
    const first = new QuotaLedger({ persistence: store });
    await expect(first.acquire('k', { rpd: 1 }, undefined, () => { throw new Error('dispatch exploded'); }))
      .rejects.toThrow(/dispatch exploded/);
    const second = new QuotaLedger({ persistence: store });
    await expect(second.acquire('k', { rpd: 1 })).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it('cooldown state survives restart (pacing is not reset)', async () => {
    const store = new FileQuotaStore(join(dir, 'quota.json'));
    const t0 = Date.now();
    const first = new QuotaLedger({ persistence: store, now: () => new Date(t0) });
    first.cooldown('k', 60_000);
    const second = new QuotaLedger({ persistence: store, now: () => new Date(t0 + 1000) });
    const controller = new AbortController();
    let dispatched = 0;
    const pending = second.acquire('k', { rpm: 600 }, controller.signal, () => { dispatched++; });
    setTimeout(() => controller.abort(new Error('test abort')), 30);
    await expect(pending).rejects.toThrow();
    expect(dispatched).toBe(0); // it was still waiting out the restored cooldown
  });
});

describe('job persistence (acceptance 1, 6, 7)', () => {
  it('a terminal job survives a JobManager restart with its result intact', async () => {
    const store = new FileJobStore(join(dir, 'jobs.json'));
    const first = new JobManager(mockConfig, { jobStore: store });
    const started = first.start({ question: 'persist me' });
    const finished = await waitTerminal(first, started.id);
    expect(finished.result).toBeDefined(); // terminal with a materialized result
    // P1-1 regression: persistence shares the settlement boundary —
    // the moment a poll can observe the terminal status, the snapshot
    // is already durable. No sleep: any gap here is the bug.
    expect(existsSync(join(dir, 'jobs.json'))).toBe(true);
    expect(new FileJobStore(join(dir, 'jobs.json')).load().map((j) => j.id)).toContain(started.id);

    const second = new JobManager(mockConfig, { jobStore: store });
    const restored = second.get(started.id);
    expect(restored?.status).toBe(finished.status);
    expect(jobToResult(restored!)).toEqual(jobToResult(finished));
  });

  it('a jobs.json holding a non-terminal record is rejected; the manager also filters defensively', () => {
    const path = join(dir, 'jobs.json');
    const running = { ...v1Job('j-run'), status: 'running', result: undefined };
    writeFileSync(path, JSON.stringify({ schema_version: 1, jobs: [running, v1Job('j-done')] }));
    // We never persist running jobs, so one on disk means a foreign or
    // corrupt file: startup fails rather than guessing.
    expect(() => new FileJobStore(path).load()).toThrow(/not a terminal job record/);
    // And if any store implementation hands the manager a mixed set,
    // only terminal records are restored.
    const stub = { load: (): Job[] => [running as Job, v1Job('j-done')], save: (): void => {} };
    const manager = new JobManager(mockConfig, { jobStore: stub });
    expect(manager.get('j-run')).toBeUndefined();
    expect(manager.get('j-done')?.status).toBe('completed');
  });

  it('restore keeps the newest 100 terminal jobs in file order', () => {
    const path = join(dir, 'jobs.json');
    const jobs = Array.from({ length: 101 }, (_, i) => v1Job(`j${i}`));
    writeFileSync(path, JSON.stringify({ schema_version: 1, jobs }));
    const manager = new JobManager(mockConfig, { jobStore: new FileJobStore(path) });
    expect(manager.get('j0')).toBeUndefined();
    expect(manager.get('j1')?.id).toBe('j1');
    expect(manager.get('j100')?.id).toBe('j100');
  });

  it('a failed terminal save leaves the result in memory, halts mutations, and annotates', async () => {
    const health = new PersistenceHealth('durable');
    const failingStore = {
      load: (): Job[] => [],
      save: (): void => { throw health.fail('jobs save', new Error('disk full (injected)')); },
    };
    const manager = new JobManager(mockConfig, { jobStore: failingStore, health });
    const started = manager.start({ question: 'will complete anyway' });
    const finished = await waitTerminal(manager, started.id);
    // The save attempt happens inside run()'s finally, synchronously
    // after the terminal status is set — no sleep needed to observe it.
    expect(finished.result).toBeDefined(); // the observation stands in memory
    expect(health.mode).toBe('failed');
    expect(manager.persistenceAnnotation()).toBe('failed');
    expect(() => manager.start({ question: 'nope' })).toThrow(/persistence failed/);
  });

  it('a timed-out shutdown permanently disables writes; a late-settling task cannot overwrite a successor', async () => {
    const path = join(dir, 'jobs.json');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    // Hang the first provider call; shutdown() must time out while the task is in flight.
    const spy = vi.spyOn(MockProvider.prototype, 'chat').mockImplementationOnce(() => gate.then(() => 'late reply'));
    try {
      const health = new PersistenceHealth('durable');
      const manager = new JobManager(mockConfig, { jobStore: new FileJobStore(path), health });
      const started = manager.start({ question: 'hang' });
      for (let i = 0; i < 200 && spy.mock.calls.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(spy.mock.calls.length).toBeGreaterThan(0);
      // Times out instead of rejecting; after this the lock may move on.
      await manager.shutdown(50);
      expect(existsSync(path)).toBe(false);
      // The old task settles late (its provider call finally returns).
      // Item 4 slice 3: a shutdown-aborted run pauses instead of failing —
      // it never reaches a terminal state, so wait for the pause marker.
      release();
      await vi.waitFor(() => {
        if (!manager.get(started.id)?.progress.includes('paused for resume')) throw new Error('not paused yet');
      }, { timeout: 5000, interval: 10 });
      expect(manager.get(started.id)?.status).toBe('running');
      // P1-2: the late settlement must not have written anything.
      expect(existsSync(path)).toBe(false);
      expect(health.mode).toBe('durable'); // no failed write was even attempted
    } finally {
      spy.mockRestore();
    }
  });

  it('a write-disabled ledger keeps accounting in memory but stops touching disk', async () => {
    const qpath = join(dir, 'quota.json');
    const ledger = new QuotaLedger({ persistence: new FileQuotaStore(qpath) });
    ledger.disableWrites();
    let dispatched = 0;
    await ledger.acquire('k', { rpd: 5 }, undefined, () => { dispatched++; });
    expect(dispatched).toBe(1);
    expect(existsSync(qpath)).toBe(false);
    await expect(ledger.acquire('k', { rpd: 1 })).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it('round-4: only the outer teardown dispose fails — the post-settlement transition is persisted', async () => {
    const path = join(dir, 'jobs.json');
    // Isolate the exact regression path: the protocol-internal dispose
    // (first call per instance) succeeds so run() settles to its normal
    // terminal state and persists; the outer withProviderScope() teardown
    // dispose (second call per instance) throws afterwards. The failed
    // transition must be persisted too, or memory and disk disagree
    // after a restart. (An all-disposes-throw mock fails inside run()
    // instead and cannot isolate this path — round-3 P2.)
    const proto = MockProvider.prototype as unknown as { dispose?: () => Promise<void> };
    const orig = proto.dispose;
    const disposeCounts = new Map<unknown, number>();
    proto.dispose = async function (this: unknown): Promise<void> {
      const n = (disposeCounts.get(this) ?? 0) + 1;
      disposeCounts.set(this, n);
      if (n >= 2) throw new Error('cleanup boom (injected)');
    };
    try {
      const jobStore = new FileJobStore(path);
      // Spy the durable write order: settlement must hit disk with the
      // normal terminal state BEFORE the outer catch overwrites it.
      const written: string[] = [];
      const origSave = jobStore.save.bind(jobStore);
      jobStore.save = (jobs: Job[]) => {
        written.push(...jobs.map((j) => j.status));
        origSave(jobs);
      };
      const manager = new JobManager(mockConfig, { jobStore });
      const started = manager.start({ question: 'dispose fails' });
      // run() settles to its normal terminal state first (partial for
      // this mock config); the outer teardown then flips the job to
      // failed — wait for that transition explicitly rather than for the
      // first terminal state.
      const failed = await waitForStatus(manager, started.id, 'failed');
      expect(disposeCounts.size).toBe(1);
      expect([...disposeCounts.values()]).toEqual([2]);
      expect(failed.error).toMatch(/cleanup failed/i);
      // The settlement persist wrote the normal terminal state, then the
      // outer catch persisted the failed transition — in that order.
      expect(written).toEqual(['partial', 'failed']);
      // …and the failed transition is on disk: no sleep, the outer catch
      // persists synchronously.
      const onDisk = new FileJobStore(path).load();
      expect(onDisk.map((j) => j.id)).toContain(started.id);
      expect(onDisk.find((j) => j.id === started.id)?.status).toBe('failed');
      // A restart observes the same failed result.
      const second = new JobManager(mockConfig, { jobStore: new FileJobStore(path) });
      expect(jobToResult(second.get(started.id)!)).toEqual(jobToResult(failed));
    } finally {
      if (orig === undefined) delete proto.dispose;
      else proto.dispose = orig;
    }
  });
});

function wiredHandoffStore(path: string, health = new PersistenceHealth('durable')) {
  const { log, committed } = HandoffLog.open(path);
  const store = HandoffStore.fromEvents(committed.events, {
    health,
    appendEvent: (ev) => log.append(ev),
  });
  return { store, log, committed };
}

describe('handoff persistence (acceptance 2, 4, 5, 6)', () => {
  it('records survive restart; idempotency and seq continue; conflicts still rejected', () => {
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const getJob = (id: string) => jobs.get(id);
    const { store } = wiredHandoffStore(path);
    const handoff = store.createHandoff(getJob, 'job-v1');
    const key = handoff.actions[0].action_key;
    store.addHostAction({ handoff_id: handoff.handoff_id, source_action_id: 'extra', source: { text: 'host step' }, host: 'codex' });
    const disp = { handoff_id: handoff.handoff_id, disposition_id: 'd1', action_key: key, disposition: 'accepted' as const, host: 'codex', at: '2026-10-22T01:00:00.000Z' };
    const storedDisp = store.reportDisposition(disp);
    store.reportReceipt({
      handoff_id: handoff.handoff_id, receipt_id: 'r1', action_key: key, attempt_id: 'a1',
      host: 'codex', at: '2026-10-22T02:00:00.000Z', outcome: 'succeeded', evidence: [],
    });
    const before = store.status(handoff.handoff_id);
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(4);

    const { store: reopened } = wiredHandoffStore(path);
    expect(reopened.status(handoff.handoff_id)).toEqual(before);
    // Idempotent re-report after restart: same record, no new event line.
    expect(reopened.reportDisposition(disp)).toEqual(storedDisp);
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(4);
    // Conflict after restart: same id, different payload.
    expect(() => reopened.reportDisposition({ ...disp, note: 'changed' })).toThrow(/different payload/);
    // New events continue past the restored high-water marks.
    const next = reopened.reportDisposition({ ...disp, disposition_id: 'd2', disposition: 'deferred' });
    expect(next.seq).toBe(storedDisp.seq + 2); // host action also consumed a seq
    expect(reopened.seqGlobalHighWater).toBe(5);
  });

  it('a torn tail is truncated at open, then appends continue cleanly across another restart', () => {
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(path);
    store.createHandoff((id) => jobs.get(id), 'job-v1');
    const committedSize = statSync(path).size;
    appendFileSync(path, '{"v":1,"seq_glo'); // torn write, no newline

    const diagnostics: string[] = [];
    const { log, committed } = HandoffLog.open(path, (m) => diagnostics.push(m));
    expect(committed.events).toHaveLength(1);
    expect(committed.tornBytes).toBeGreaterThan(0);
    expect(diagnostics.join(' ')).toMatch(/truncated/);
    expect(statSync(path).size).toBe(committedSize);

    const store2 = HandoffStore.fromEvents(committed.events, { appendEvent: (ev) => log.append(ev) });
    const h = store2.listHandoffs()[0];
    store2.reportDisposition({
      handoff_id: h.handoff_id, disposition_id: 'd1', action_key: h.actions[0].action_key,
      disposition: 'accepted', host: 'codex', at: '2026-10-22T01:00:00.000Z',
    });
    const { committed: again } = HandoffLog.open(path);
    expect(again.events).toHaveLength(2);
    expect(again.tornBytes).toBe(0);
  });

  it('a complete-but-corrupt line fails startup and leaves the file untouched', () => {
    const path = join(dir, 'handoffs.jsonl');
    const good = JSON.stringify({
      v: 1, seq_global: 1, at: '2026-10-22T00:00:00.000Z', kind: 'handoff_created',
      payload: { handoff: { handoff_id: 'h_x' } },
    });
    // Framing-level check only here: the good line is structurally a
    // valid envelope; semantic validation is exercised separately.
    writeFileSync(path, good + '\n' + '{"broken json"\n');
    const before = readFileSync(path);
    expect(() => readCommittedLog(path)).toThrow(/corrupt event at line 2/);
    expect(readFileSync(path)).toEqual(before);
  });

  it('P2-2: a semantically corrupt history fails startup with the file byte-identical, torn tail included', () => {
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(path);
    const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
    // Semantically corrupt the committed history (second handoff for
    // the same job) AND leave a torn tail behind it.
    const corrupt = {
      v: 1, seq_global: 2, at: '2026-10-22T00:00:00.000Z', kind: 'handoff_created',
      payload: {
        handoff: {
          handoff_id: 'h_other', created_at: '2026-10-22T00:00:00.000Z', job_id: 'job-v1',
          digest: handoff.digest, snapshot: handoff.snapshot,
          actions: handoff.actions.map((a) => ({ ...a, action_key: a.action_key.replace(handoff.handoff_id, 'h_other') })),
          dispositions: [], receipts: [],
        },
      },
    };
    appendFileSync(path, JSON.stringify(corrupt) + '\n' + '{"v":1,"seq_glo'); // torn tail
    const before = readFileSync(path);
    // Full bootstrap must refuse without modifying the file — the torn
    // tail is only repaired after the history validates.
    process.env.WITAN_STATE_DIR = dir;
    expect(() => openDurableState()).toThrow(/second handoff for job/);
    expect(readFileSync(path)).toEqual(before);
  });

  it('replay rejects histories the live store would reject', () => {
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(path);
    const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
    const { committed } = HandoffLog.open(path);
    const created = committed.events[0];

    // Second handoff for the same job under a different id.
    const dupeJob = structuredClone(created) as HandoffEvent;
    if (dupeJob.kind === 'handoff_created') {
      dupeJob.seq_global = 2;
      dupeJob.payload.handoff = { ...dupeJob.payload.handoff, handoff_id: 'h_other' };
    }
    expect(() => HandoffStore.fromEvents([created, dupeJob])).toThrow(/second handoff for job/);

    // seq_global not increasing.
    const dupeSeq = structuredClone(created) as HandoffEvent;
    expect(() => HandoffStore.fromEvents([created, dupeSeq])).toThrow(/strictly increasing integer/);

    // Tampered snapshot: digest no longer matches.
    const tampered = structuredClone(created) as HandoffEvent;
    if (tampered.kind === 'handoff_created') {
      (tampered.payload.handoff.snapshot.actions[0] as Record<string, unknown>).title = 'Forged';
    }
    expect(() => HandoffStore.fromEvents([tampered])).toThrow(/digest does not match/);

    // Disposition against an action that does not exist.
    const badRef: HandoffEvent = {
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'disposition_recorded',
      payload: {
        handoff_id: handoff.handoff_id,
        disposition: {
          handoff_id: handoff.handoff_id, disposition_id: 'dX', action_key: 'nope',
          disposition: 'accepted', host: 'codex', at: '2026-10-22T01:00:00.000Z', seq: 1,
        },
      },
    };
    expect(() => HandoffStore.fromEvents([created, badRef])).toThrow(/unknown action_key/);
  });

  it('replay rejects records the live validators would reject', () => {
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(path);
    const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
    const { committed } = HandoffLog.open(path);
    const created = committed.events[0];
    const key = handoff.actions[0].action_key;

    // Tampered native action source with the snapshot/digest untouched.
    const tamperedSource = structuredClone(created) as HandoffEvent;
    if (tamperedSource.kind === 'handoff_created') {
      (tamperedSource.payload.handoff.actions[0] as unknown as Record<string, unknown>).source = { id: 'action-1', title: 'Forged' };
    }
    expect(() => HandoffStore.fromEvents([tamperedSource])).toThrow(/differs from the frozen snapshot/);

    // Receipt missing attempt_id/host/at/evidence (intentionally
    // malformed — cast through unknown, replay must reject it).
    const thinReceipt = {
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'receipt_recorded',
      payload: {
        handoff_id: handoff.handoff_id,
        receipt: {
          handoff_id: handoff.handoff_id, receipt_id: 'r1', action_key: key,
          outcome: 'succeeded', seq: 1,
        },
      },
    } as unknown as HandoffEvent;
    expect(() => HandoffStore.fromEvents([created, thinReceipt])).toThrow(/attempt_id must be a non-empty string/);

    // Receipt with a malformed evidence array.
    const badEvidence = {
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'receipt_recorded',
      payload: {
        handoff_id: handoff.handoff_id,
        receipt: {
          handoff_id: handoff.handoff_id, receipt_id: 'r1', action_key: key,
          attempt_id: 'a1', host: 'codex', at: '2026-10-22T02:00:00.000Z',
          outcome: 'succeeded', evidence: [{ kind: 'log' }], seq: 1,
        },
      },
    } as unknown as HandoffEvent;
    expect(() => HandoffStore.fromEvents([created, badEvidence])).toThrow(/ref must be a non-empty string/);

    // Disposition missing host/at.
    const thinDisp = {
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'disposition_recorded',
      payload: {
        handoff_id: handoff.handoff_id,
        disposition: {
          handoff_id: handoff.handoff_id, disposition_id: 'd1', action_key: key,
          disposition: 'accepted', seq: 1,
        },
      },
    } as unknown as HandoffEvent;
    expect(() => HandoffStore.fromEvents([created, thinDisp])).toThrow(/host must be a non-empty string/);

    // Host action missing added_by.
    const thinHost: HandoffEvent = {
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'host_action_added',
      payload: {
        handoff_id: handoff.handoff_id,
        action: {
          action_key: `${handoff.handoff_id}:host:extra`, source_action_id: 'extra',
          host_added: true, source: { text: 'x' }, added_seq: 1,
        },
      },
    };
    expect(() => HandoffStore.fromEvents([created, thinHost])).toThrow(/added_by must be a non-empty string/);
  });

  it('re-review P2-1: replay rejects cross-handoff refs, non-integer seqs, blank evidence, and dropped native actions', () => {
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(path);
    const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
    const { committed } = HandoffLog.open(path);
    const created = committed.events[0];
    const key = handoff.actions[0].action_key;
    const goodReceipt = (over: Record<string, unknown>) => ({
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'receipt_recorded',
      payload: {
        handoff_id: handoff.handoff_id,
        receipt: {
          handoff_id: handoff.handoff_id, receipt_id: 'r1', action_key: key,
          attempt_id: 'a1', host: 'codex', at: '2026-10-22T02:00:00.000Z',
          outcome: 'succeeded', evidence: [{ kind: 'log', ref: 'x' }], seq: 1,
          ...over,
        },
      },
    } as unknown as HandoffEvent);

    // Receipt filed under the wrong handoff.
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ handoff_id: 'h_other' })]))
      .toThrow(/does not match the event payload/);
    // Non-integer seq.
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ seq: 1.5 })]))
      .toThrow(/not an increasing integer/);
    // Blank evidence kind/ref.
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ evidence: [{ kind: ' ', ref: 'x' }] })]))
      .toThrow(/kind must be a non-empty string/);
    // All native actions deleted while the snapshot/digest is intact.
    const dropped = structuredClone(created) as HandoffEvent;
    if (dropped.kind === 'handoff_created') {
      (dropped.payload.handoff as unknown as Record<string, unknown>).actions = [];
    }
    expect(() => HandoffStore.fromEvents([dropped])).toThrow(/do not exactly cover/);
  });

  it('round-3 P2: replay rejects every record shape the live validators reject', () => {
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(path);
    const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
    const { committed } = HandoffLog.open(path);
    const created = committed.events[0];
    const key = handoff.actions[0].action_key;

    const goodReceipt = (over: Record<string, unknown>) => ({
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'receipt_recorded',
      payload: {
        handoff_id: handoff.handoff_id,
        receipt: {
          handoff_id: handoff.handoff_id, receipt_id: 'r1', action_key: key,
          attempt_id: 'a1', host: 'codex', at: '2026-10-22T02:00:00.000Z',
          outcome: 'succeeded', evidence: [{ kind: 'log', ref: 'x' }], seq: 1,
          ...over,
        },
      },
    } as unknown as HandoffEvent);

    // Live reqString rejects empty ids; replay must too.
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ receipt_id: '' })]))
      .toThrow(/receipt_id must be a non-empty string/);
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ attempt_id: '' })]))
      .toThrow(/attempt_id must be a non-empty string/);
    // Live reqString rejects blank strings, not just empty ones.
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ host: '  ' })]))
      .toThrow(/host must be a non-empty string/);
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ at: ' ' })]))
      .toThrow(/at must be a non-empty string/);
    // Live rejects a non-object verification and a non-string note.
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ verification: 42 })]))
      .toThrow(/verification must be an object/);
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ evidence: [{ kind: 'log', ref: 'x', note: 42 }] })]))
      .toThrow(/note must be a string/);
    // A verification with a blank method fails the shared validator.
    expect(() => HandoffStore.fromEvents([created, goodReceipt({ verification: { method: ' ', by: 'x' } })]))
      .toThrow(/method must be a non-empty string/);

    // A host action without its source object: the live path always stores it.
    // (Cast through unknown — the type system would forbid this shape,
    // which is exactly why replay must reject it.)
    const noSource = {
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'host_action_added',
      payload: {
        handoff_id: handoff.handoff_id,
        action: {
          action_key: `${handoff.handoff_id}:host:extra`, source_action_id: 'extra',
          host_added: true, added_by: 'codex', added_seq: 1,
        },
      },
    } as unknown as HandoffEvent;
    expect(() => HandoffStore.fromEvents([created, noSource])).toThrow(/source must be an object/);

    // Round-4 P2: a source that parses from JSON but is not a JSON value
    // ({"n":1e400} -> Infinity) is rejected by the live path and must be
    // rejected by replay too — otherwise the restored state holds a value
    // the live store could never have written.
    const nonJsonSource = {
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'host_action_added',
      payload: {
        handoff_id: handoff.handoff_id,
        action: {
          action_key: `${handoff.handoff_id}:host:extra`, source_action_id: 'extra',
          host_added: true, source: { n: Infinity }, added_by: 'codex', added_seq: 1,
        },
      },
    } as unknown as HandoffEvent;
    expect(() => HandoffStore.fromEvents([created, nonJsonSource]))
      .toThrow(/non-finite numbers are not JSON values/);
  });

  it('round-5 P2: a real JSONL startup refuses a non-finite host-action source, file untouched', () => {
    // The full startup path (not just fromEvents): a hand-edited JSONL
    // line whose source parses from JSON but is not a JSON value.
    // NOTE: the raw literal 1e400 must be written as text — JSON.stringify
    // would turn Infinity into null and lose the counterexample.
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(path);
    const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
    const { committed } = HandoffLog.open(path);
    const created = committed.events[0];
    const actionKey = `${handoff.handoff_id}:host:extra`;
    const badLine = JSON.stringify({
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'host_action_added',
      payload: {
        handoff_id: handoff.handoff_id,
        action: {
          action_key: actionKey, source_action_id: 'extra', host_added: true,
          source: { n: 'NUM' }, added_by: 'codex', added_seq: 1,
        },
      },
    }).replace('"NUM"', '1e400');
    expect(badLine).toContain('1e400');
    writeFileSync(path, JSON.stringify(created) + '\n' + badLine + '\n' + '{"v":1,"seq_glo'); // torn tail
    const before = readFileSync(path);
    process.env.WITAN_STATE_DIR = dir;
    // Startup refuses on the non-finite source; the file (including the
    // torn tail, which must NOT be truncated) is byte-identical, and the
    // lock is released so a later attempt can retry.
    expect(() => openDurableState()).toThrow(/non-finite numbers are not JSON values/);
    expect(readFileSync(path)).toEqual(before);
    const retry = StateLock.acquire(dir);
    retry.release();
  });

  it('round-3 P2: replay rejects bad disposition and handoff record shapes', () => {
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(path);
    const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
    const { committed } = HandoffLog.open(path);
    const created = committed.events[0];
    const key = handoff.actions[0].action_key;

    // Dispositions: blank host/at, empty disposition_id, and a
    // disposition whose own handoff_id disagrees with the envelope.
    const goodDisp = (over: Record<string, unknown>) => ({
      v: 1, seq_global: 2, at: '2026-10-22T01:00:00.000Z', kind: 'disposition_recorded',
      payload: {
        handoff_id: handoff.handoff_id,
        disposition: {
          handoff_id: handoff.handoff_id, disposition_id: 'd1', action_key: key,
          disposition: 'accepted', host: 'codex', at: '2026-10-22T01:00:00.000Z', seq: 1,
          ...over,
        },
      },
    } as unknown as HandoffEvent);
    expect(() => HandoffStore.fromEvents([created, goodDisp({ host: ' ' })]))
      .toThrow(/host must be a non-empty string/);
    expect(() => HandoffStore.fromEvents([created, goodDisp({ at: '' })]))
      .toThrow(/at must be a non-empty string/);
    expect(() => HandoffStore.fromEvents([created, goodDisp({ disposition_id: '' })]))
      .toThrow(/disposition_id must be a non-empty string/);
    expect(() => HandoffStore.fromEvents([created, goodDisp({ handoff_id: 'h_other' })]))
      .toThrow(/does not match the event payload/);

    // The handoff record itself: blank ids and unknown keys.
    const blankJob = structuredClone(created) as HandoffEvent;
    if (blankJob.kind === 'handoff_created') {
      (blankJob.payload.handoff as unknown as Record<string, unknown>).job_id = ' ';
    }
    expect(() => HandoffStore.fromEvents([blankJob])).toThrow(/job_id must be a non-empty string/);
    const extraKey = structuredClone(created) as HandoffEvent;
    if (extraKey.kind === 'handoff_created') {
      (extraKey.payload.handoff as unknown as Record<string, unknown>).forged = true;
    }
    expect(() => HandoffStore.fromEvents([extraKey])).toThrow(/unknown field "forged"/);
  });

  it('the cap blocks only genuinely new handoffs; existing ones stay usable', () => {
    const path = join(dir, 'handoffs.jsonl');
    const { log, committed } = HandoffLog.open(path);
    const store = HandoffStore.fromEvents(committed.events, {
      maxHandoffs: 2,
      appendEvent: (ev) => log.append(ev),
    });
    const jobs = new Map([['j1', v1Job('j1')], ['j2', v1Job('j2')], ['j3', v1Job('j3')]]);
    const getJob = (id: string) => jobs.get(id);
    const h1 = store.createHandoff(getJob, 'j1');
    store.createHandoff(getJob, 'j2');
    expect(() => store.createHandoff(getJob, 'j3')).toThrow(/limit reached/);
    expect(store.createHandoff(getJob, 'j1').handoff_id).toBe(h1.handoff_id);
    const disp = store.reportDisposition({
      handoff_id: h1.handoff_id, disposition_id: 'd1', action_key: h1.actions[0].action_key,
      disposition: 'accepted', host: 'codex', at: '2026-10-22T01:00:00.000Z',
    });
    expect(disp.seq).toBe(1);
  });

  it('an event with a newer version is refused', () => {
    const path = join(dir, 'handoffs.jsonl');
    writeFileSync(path, JSON.stringify({ v: 2, seq_global: 1, at: 't', kind: 'handoff_created', payload: {} }) + '\n');
    expect(() => readCommittedLog(path)).toThrow(/unsupported event version 2/);
  });
});

describe('HIL persistence faults (slice 4)', () => {
  const RENDER = () => ({ manifest: '# Manifest\nfrozen text', template_version: 1 });

  function hilHistory(path: string) {
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(path);
    const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
    const key = handoff.actions[0].action_key;
    store.createHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', action_key: key,
      created_by: 'codex', at: '2026-10-24T01:00:00Z',
      instructions: 'Go file the form.', risk_notes: [],
    }, RENDER);
    store.reportReceipt({
      handoff_id: handoff.handoff_id, receipt_id: 'r1', action_key: key, attempt_id: 'a1',
      host: 'codex', at: '2026-10-24T02:00:00Z', outcome: 'succeeded', evidence: [],
      assignment_id: 'as-1', human_source: { via: 'human_feedback', confirmations_completed: true },
    });
    store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c1',
      by: 'codex', at: '2026-10-24T03:00:00Z', reason: 'completed',
    });
    const { committed } = HandoffLog.open(path);
    return { handoff, key, events: committed.events };
  }

  it('HIL records survive a restart: projection, linkage and the frozen manifest roundtrip', () => {
    const path = join(dir, 'handoffs.jsonl');
    const { handoff } = hilHistory(path);
    const { store } = wiredHandoffStore(path);
    const status = store.status(handoff.handoff_id, { includeManifests: true });
    expect(status.assignments).toHaveLength(1);
    expect(status.assignments[0].manifest).toBe('# Manifest\nfrozen text');
    expect(status.assignments[0].projection.status).toBe('closed');
    expect(status.assignments[0].projection.receipts).toHaveLength(1);
    expect(status.rollup.counts).toMatchObject({ assignments: 1, open_assignments: 0 });
  });

  it('uncertain commit: a create/close whose line landed but whose call failed recovers by same-id retry after restart (spec acceptance 13)', () => {
    const path = join(dir, 'handoffs.jsonl');
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const lineCount = () => readFileSync(path, 'utf8').trim().split('\n').length;
    // A store whose appender durably writes the line and THEN fails —
    // the caller cannot tell whether the write committed.
    const crashingStore = (failKind: string) => {
      const { log, committed } = HandoffLog.open(path);
      let armed = true;
      return HandoffStore.fromEvents(committed.events, {
        appendEvent: (ev) => {
          log.append(ev);
          if (armed && ev.kind === failKind) {
            armed = false;
            throw new Error('simulated crash after commit');
          }
        },
      });
    };

    const s1 = crashingStore('human_assignment_created');
    const handoff = s1.createHandoff((id) => jobs.get(id), 'job-v1');
    const input = {
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', action_key: handoff.actions[0].action_key,
      created_by: 'codex', at: '2026-10-24T01:00:00Z', instructions: 'Go file the form.', risk_notes: [],
    };
    expect(() => s1.createHumanAssignment(input, RENDER)).toThrow(/simulated crash after commit/);
    const afterCrash = lineCount();

    // Restart: the assignment IS there. Same-id, same-payload retry
    // returns the stored record (renderer not re-invoked), appends
    // nothing, and leaves exactly one assignment.
    const { store: s2 } = wiredHandoffStore(path);
    const retried = s2.createHumanAssignment(input, () => {
      throw new Error('renderer must not run on an idempotent retry');
    });
    expect(retried.assignment_id).toBe('as-1');
    expect(lineCount()).toBe(afterCrash);
    expect(s2.status(handoff.handoff_id).assignments).toHaveLength(1);

    // Same pattern for the closure.
    const s3 = crashingStore('human_assignment_closed');
    const closure = {
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c1',
      by: 'codex', at: '2026-10-24T03:00:00Z', reason: 'completed' as const,
    };
    expect(() => s3.closeHumanAssignment(closure)).toThrow(/simulated crash after commit/);
    const afterCloseCrash = lineCount();
    const { store: s4 } = wiredHandoffStore(path);
    expect(s4.closeHumanAssignment(closure).closure_id).toBe('c1');
    expect(lineCount()).toBe(afterCloseCrash);
    const status = s4.status(handoff.handoff_id);
    expect(status.assignments).toHaveLength(1);
    expect(status.assignments[0].projection.status).toBe('closed');
  });

  it('a tampered manifest_digest in the log refuses the whole history', () => {
    const path = join(dir, 'handoffs.jsonl');
    const { events } = hilHistory(path);
    const tampered = structuredClone(events) as HandoffEvent[];
    const created = tampered.find((e) => e.kind === 'human_assignment_created');
    if (created?.kind === 'human_assignment_created') {
      created.payload.assignment.manifest_digest = 'f'.repeat(64);
    }
    expect(() => HandoffStore.fromEvents(tampered)).toThrow(/manifest_digest does not match/);
  });

  it('a tampered content field (instructions) refuses via the recomputed digest', () => {
    const path = join(dir, 'handoffs.jsonl');
    const { events } = hilHistory(path);
    const tampered = structuredClone(events) as HandoffEvent[];
    const created = tampered.find((e) => e.kind === 'human_assignment_created');
    if (created?.kind === 'human_assignment_created') {
      created.payload.assignment.instructions = 'Forged instructions';
    }
    expect(() => HandoffStore.fromEvents(tampered)).toThrow(/manifest_digest does not match/);
  });

  it('replay refuses HIL histories the live store would reject', () => {
    const path = join(dir, 'handoffs.jsonl');
    const { handoff, key, events } = hilHistory(path);
    const created = events[0];
    const assigned = events.find((e) => e.kind === 'human_assignment_created')!;

    // Assignment event for an unknown handoff.
    const unknownHandoff = structuredClone(assigned) as HandoffEvent;
    if (unknownHandoff.kind === 'human_assignment_created') {
      unknownHandoff.seq_global = 99;
      unknownHandoff.payload.handoff_id = 'h_nope';
      unknownHandoff.payload.assignment.handoff_id = 'h_nope';
    }
    expect(() => HandoffStore.fromEvents([created, unknownHandoff])).toThrow(/unknown handoff/);

    // Same assignment_id, different payload, later in the log.
    const dupe = structuredClone(assigned) as HandoffEvent;
    if (dupe.kind === 'human_assignment_created') {
      dupe.seq_global = 99;
      dupe.payload.assignment.instructions = 'Different instructions';
      // Keep the digest consistent with the forged content is
      // impossible without the digest inputs changing too — replay
      // must refuse on the digest or the payload conflict; either is
      // a refusal.
    }
    expect(() => HandoffStore.fromEvents([...events, dupe])).toThrow(/duplicate assignment_id/);

    // Closure for an unknown assignment.
    const badClose: HandoffEvent = {
      v: 1, seq_global: 99, at: '2026-10-24T04:00:00Z', kind: 'human_assignment_closed',
      payload: {
        handoff_id: handoff.handoff_id,
        closure: {
          handoff_id: handoff.handoff_id, assignment_id: 'as-nope', closure_id: 'cX',
          by: 'codex', at: '2026-10-24T04:00:00Z', reason: 'withdrawn', seq: 9,
        },
      },
    };
    expect(() => HandoffStore.fromEvents([...events, badClose])).toThrow(/unknown assignment_id/);

    // A receipt carrying human_source without assignment_id.
    const unanchored = {
      v: 1, seq_global: 99, at: '2026-10-24T04:00:00Z', kind: 'receipt_recorded',
      payload: {
        handoff_id: handoff.handoff_id,
        receipt: {
          handoff_id: handoff.handoff_id, receipt_id: 'rX', action_key: key, attempt_id: 'aX',
          host: 'codex', at: '2026-10-24T04:00:00Z', outcome: 'succeeded', evidence: [],
          human_source: { via: 'human_feedback' }, seq: 9,
        },
      },
    } as unknown as HandoffEvent;
    expect(() => HandoffStore.fromEvents([...events, unanchored])).toThrow(/requires assignment_id/);

    // A receipt for a REAL second action of the same handoff, linked
    // to an assignment that belongs to the FIRST action: replay must
    // reach the assignment/action consistency check and refuse with
    // exactly that error (an unknown-action receipt would be refused
    // earlier and would not prove this check).
    const path2 = join(dir, 'handoffs2.jsonl');
    const jobs2 = new Map([['job-v1', v1Job('job-v1')]]);
    const { store: s2 } = wiredHandoffStore(path2);
    const h2 = s2.createHandoff((id) => jobs2.get(id), 'job-v1');
    const hostAction = s2.addHostAction({
      handoff_id: h2.handoff_id, source_action_id: 'extra', source: { text: 'host step' }, host: 'codex',
    });
    s2.createHumanAssignment({
      handoff_id: h2.handoff_id, assignment_id: 'as-1', action_key: h2.actions[0].action_key,
      created_by: 'codex', at: '2026-10-24T01:00:00Z', instructions: 'Go file the form.', risk_notes: [],
    }, RENDER);
    const ev2 = HandoffLog.open(path2).committed.events;
    const crossAction = {
      v: 1, seq_global: 99, at: '2026-10-24T04:00:00Z', kind: 'receipt_recorded',
      payload: {
        handoff_id: h2.handoff_id,
        receipt: {
          handoff_id: h2.handoff_id, receipt_id: 'rY', action_key: hostAction.action_key,
          attempt_id: 'aY', host: 'codex', at: '2026-10-24T04:00:00Z', outcome: 'failed',
          evidence: [], assignment_id: 'as-1', seq: 9,
        },
      },
    } as unknown as HandoffEvent;
    expect(() => HandoffStore.fromEvents([...ev2, crossAction])).toThrow(/belongs to a different action/);
  });

  it('a corrupt HIL history fails durable startup with the file byte-identical', () => {
    const path = join(dir, 'handoffs.jsonl');
    const { events } = hilHistory(path);
    const lines = events.map((e) => JSON.stringify(e));
    // Corrupt the created-assignment line: instructions forged, digest stale.
    const forged = structuredClone(events.find((e) => e.kind === 'human_assignment_created')!) as HandoffEvent;
    if (forged.kind === 'human_assignment_created') forged.payload.assignment.instructions = 'Forged';
    const idx = lines.findIndex((l) => l.includes('human_assignment_created'));
    lines[idx] = JSON.stringify(forged);
    writeFileSync(path, lines.join('\n') + '\n');
    const before = readFileSync(path);
    process.env.WITAN_STATE_DIR = dir;
    expect(() => openDurableState()).toThrow(/manifest_digest does not match/);
    expect(readFileSync(path)).toEqual(before);
  });
});

describe('bootstrap and export (acceptance 5, 8, 10)', () => {
  it('durable startup holds the lock, validates files, and fails closed on a bad version', () => {
    process.env.WITAN_STATE_DIR = dir;
    const first = openDurableState();
    expect(existsSync(join(dir, 'lock'))).toBe(true);
    expect(() => openDurableState()).toThrow(/locked by pid/);
    first.lock.release();

    writeFileSync(join(dir, 'quota.json'), JSON.stringify({
      schema_version: 99, day_counts: {}, limits: {}, last_call_at: {}, cooldown_until: {},
    }));
    const quotaBefore = readFileSync(join(dir, 'quota.json'), 'utf8');
    expect(() => openDurableState()).toThrow(/schema_version 99/);
    expect(readFileSync(join(dir, 'quota.json'), 'utf8')).toBe(quotaBefore); // untouched
    expect(existsSync(join(dir, 'lock'))).toBe(false); // released after failed startup
  });

  it('export materializes jobs and handoffs with the declared consistency label', () => {
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    const { store } = wiredHandoffStore(join(dir, 'handoffs.jsonl'));
    store.createHandoff((id) => jobs.get(id), 'job-v1');
    new FileJobStore(join(dir, 'jobs.json')).save([v1Job('job-v1')]);

    const snapshot = buildStateExport(dir);
    expect(snapshot.consistency).toBe('per-file visible snapshot');
    expect(snapshot.max_seq_global).toBe(1);
    expect(snapshot.jobs).toHaveLength(1);
    expect(snapshot.handoffs).toHaveLength(1);
  });

  it('annotations: volatile is explicit, durable healthy is silent, failed is loud', () => {
    expect(new PersistenceHealth('volatile').annotation()).toBe('volatile');
    const durable = new PersistenceHealth('durable');
    expect(durable.annotation()).toBeUndefined();
    durable.fail('test', new Error('boom'));
    expect(durable.annotation()).toBe('failed');
    expect(() => durable.assertWritable('anything')).toThrow(/restart to reconcile/);
  });

  it('P2-4: MCP error responses carry the persistence annotation at the unified layer', async () => {
    const path = join(dir, 'handoffs.jsonl');
    const health = new PersistenceHealth('durable');
    const { store } = wiredHandoffStore(path, health);
    const tools = buildHandoffTools(store, () => undefined, { persistenceAnnotation: () => health.annotation() });
    const byName = new Map(tools.map((t) => [t.definition.name, t]));
    const ann = { persistenceAnnotation: () => health.annotation() } as const;
    // A failing handoff handler goes through the FULL dispatch path —
    // the complete MCP response object (isError + annotated payload),
    // not just the payload builder. Healthy durable mode stays silent.
    const healthy = await dispatchToolCall(ann, byName.get('handoff_status')!, { handoff_id: '' });
    expect(healthy.isError).toBe(true);
    expect(JSON.parse(healthy.content[0].text)).toEqual({ error: expect.any(String) });
    // Failed mode: every tool error carries persistence:"failed" —
    // including the deliberate/deliberation_status handlers that never
    // touch the error object themselves.
    health.fail('test', new Error('disk gone'));
    const failed = await dispatchToolCall(ann, byName.get('handoff_status')!, { handoff_id: 'h_x' });
    expect(failed.isError).toBe(true);
    expect(JSON.parse(failed.content[0].text)).toEqual({
      error: expect.any(String),
      persistence: 'failed',
    });
    // The payload builder itself, kept for the volatile case.
    expect(toolErrorPayload(new Error('x'), () => 'volatile' as const)).toEqual({
      error: 'x',
      persistence: 'volatile',
    });
  });

  it('P2-5: state dirs are created 0700 and pre-existing loose dirs are tightened or refused', () => {
    const nested = join(dir, 'a', 'b', 'state');
    ensureStateDir(nested);
    for (const d of [join(dir, 'a'), join(dir, 'a', 'b'), nested]) {
      expect(statSync(d).mode & 0o777).toBe(0o700);
    }
    // A pre-existing loose dir is tightened, not silently kept.
    const loose = join(dir, 'loose');
    mkdirSync(loose, { recursive: true });
    chmodSync(loose, 0o755);
    ensureStateDir(loose);
    expect(statSync(loose).mode & 0o777).toBe(0o700);
  });

  it('P2-5: pre-existing state files are tightened to 0600 at startup', () => {
    process.env.WITAN_STATE_DIR = dir;
    const qpath = join(dir, 'quota.json');
    writeFileSync(qpath, JSON.stringify({
      schema_version: 1, day_counts: {}, limits: {}, last_call_at: {}, cooldown_until: {},
    }));
    chmodSync(qpath, 0o644);
    const state = openDurableState();
    try {
      expect(statSync(qpath).mode & 0o777).toBe(0o600);
    } finally {
      state.lock.release();
    }
  });

  it('volatile mode runs a full job without touching disk', async () => {
    process.env.WITAN_STATE_DIR = join(dir, 'never-created');
    const health = new PersistenceHealth('volatile');
    const manager = new JobManager(mockConfig, { health });
    expect(manager.persistenceAnnotation()).toBe('volatile');
    const started = manager.start({ question: 'volatile run' });
    const finished = await waitTerminal(manager, started.id);
    expect(finished.result).toBeDefined();
    expect(existsSync(join(dir, 'never-created'))).toBe(false);
  });

  it('a torn append followed by a failed write halts; restart truncates the torn tail', () => {
    // Fault injection with a real torn half-line: the append writes
    // partial bytes (no newline, as a crash mid-append would) and then
    // fails. The mutation must halt, and a restart must truncate the
    // torn tail so the failed event never exists in half form.
    const path = join(dir, 'handoffs.jsonl');
    const health = new PersistenceHealth('durable');
    const store = new HandoffStore({
      health,
      appendEvent: (ev) => {
        appendFileSync(path, JSON.stringify(ev).slice(0, 10)); // torn, unterminated
        throw new Error('disk full mid-append (injected)');
      },
    });
    const jobs = new Map([['job-v1', v1Job('job-v1')]]);
    expect(() => store.createHandoff((id) => jobs.get(id), 'job-v1')).toThrow(PersistenceError);
    expect(health.mode).toBe('failed');
    expect(store.handoffCount).toBe(0); // memory untouched by the failed mutation
    expect(() => store.createHandoff((id) => jobs.get(id), 'job-v1')).toThrow(/restart to reconcile/);
    // Restart: the torn tail is repaired, and the failed event is not
    // half-present — zero committed events, torn bytes were truncated.
    const { committed } = HandoffLog.open(path);
    expect(committed.events).toHaveLength(0);
    expect(committed.tornBytes).toBeGreaterThan(0);
    expect(HandoffStore.fromEvents(committed.events).handoffCount).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  it('P2-6: kill -9 mid-run never corrupts state; restart recovers after stale-lock removal', async () => {
    // Genuine crash test with a deterministic kill window: the child
    // freezes its event loop right after start(), so the job can never
    // settle — SIGKILL is guaranteed to land while it is running.
    // After restart the job must be absent (never persisted) and the
    // state must open cleanly.
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
    const script = join(dir, 'crash-child.mts');
    writeFileSync(script, `
      import { openDurableState } from ${JSON.stringify(join(repoRoot, 'src/persistence/bootstrap.ts'))};
      import { JobManager } from ${JSON.stringify(join(repoRoot, 'src/mcp/jobs.ts'))};
      const state = openDurableState(() => {});
      const manager = new JobManager(() => ({
        version: 1,
        participants: { a: { transport: 'mock' } },
        roles: { deliberators: ['a'], summarizer: 'a', verifier: 'a', decider: 'a' },
        deliberation: { max_rounds: 1 },
      }), { jobStore: state.jobStore, health: state.health });
      const job = manager.start({ question: 'crash me' });
      console.log('ready ' + job.id);
      // Freeze: the job stays running, nothing can settle or persist.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
    `);
    const child = spawn(process.execPath, ['--import', 'tsx', script], {
      env: { ...process.env, WITAN_STATE_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let jobId = '';
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('crash child never became ready')), 20000);
      let out = '';
      child.stdout!.on('data', (d) => {
        out += String(d);
        const m = out.match(/ready (\S+)/);
        if (m) { jobId = m[1]; clearTimeout(timer); resolve(); }
      });
      child.on('error', reject);
    });
    expect(jobId).toMatch(/^witan-/);
    child.kill('SIGKILL');
    await new Promise((r) => child.on('close', r));
    // The dead child left a stale lock: the operator removes it after
    // confirming the process is gone, then restart must succeed with
    // the never-settled job absent.
    rmSync(join(dir, 'lock'), { force: true });
    // Reopen the SAME directory the child used. Without this the parent
    // falls back to the ambient/default state dir: the assertions below
    // would pass vacuously against it, and startup would tighten/repair
    // real state files. The file-level afterEach restores the ambient
    // value after the test.
    process.env.WITAN_STATE_DIR = dir;
    const state = openDurableState();
    try {
      expect(state.dir).toBe(dir);
      expect(state.health.mode).toBe('durable');
      expect(state.jobStore.load().find((j) => j.id === jobId)).toBeUndefined();
      const manager = new JobManager(mockConfig, { jobStore: state.jobStore, health: state.health });
      expect(manager.get(jobId)).toBeUndefined();
    } finally {
      state.lock.release();
    }
  }, 60000);
});

describe('checkpoint store (item 4 slice 1)', () => {
  const cp = (jobId: string, phase: string): Checkpoint => ({
    schema_version: 1,
    job_id: jobId,
    protocol: 'v1',
    phase,
    state: v1State(phase, 2),
    calls_made: 3,
    topic: 't',
    max_rounds: 2,
    roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
    frozen_roster: {
      deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null,
      degraded: [], participants: [{ id: 'a', transport: 'mock' }],
    },
    updated_at: 't0',
  });

  it('round-trips one checkpoint per job through real files, latest only', () => {
    const store = new FileCheckpointStore(join(dir, 'checkpoints.json'));
    expect(store.load()).toEqual([]);
    store.save([cp('j1', 'round:1')]);
    store.save([cp('j1', 'round:2'), cp('j2', 'preflight')]);
    const loaded = store.load();
    expect(loaded.map((c) => `${c.job_id}@${c.phase}`)).toEqual(['j1@round:2', 'j2@preflight']);
  });

  it('delete removes only that job, and corrupt/versioned files are fatal', () => {
    const store = new FileCheckpointStore(join(dir, 'checkpoints.json'));
    store.save([cp('j1', 'round:1'), cp('j2', 'preflight')]);
    store.delete('j1');
    expect(store.load().map((c) => c.job_id)).toEqual(['j2']);
    store.delete('missing');
    expect(store.load().map((c) => c.job_id)).toEqual(['j2']);
    writeFileSync(join(dir, 'checkpoints.json'), JSON.stringify({ schema_version: 2, checkpoints: [] }));
    expect(() => store.load()).toThrow('schema_version');
    writeFileSync(join(dir, 'checkpoints.json'), '{not json');
    expect(() => store.load()).toThrow('corrupt');
    const leaked = cp('j3', 'round:1');
    (leaked.frozen_roster.participants as unknown as Record<string, unknown>[])[0].api_key = 'sk-secret';
    writeFileSync(join(dir, 'checkpoints.json'), JSON.stringify({ schema_version: 1, checkpoints: [leaked] }));
    expect(() => store.load()).toThrow('api_key');
  });

  it('rejects checkpoints whose v1 state internals are malformed', () => {
    const store = new FileCheckpointStore(join(dir, 'checkpoints.json'));
    const broken = cp('j1', 'round:1');
    (broken.state as { rounds: unknown }).rounds = [null];
    store.save([broken]);
    expect(() => store.load()).toThrow('rounds[0]');
  });
});

describe('checkpoint integration (item 4 slice 1)', () => {
  const cpFor = (jobId: string, phase: string): Checkpoint => ({
    schema_version: 1,
    job_id: jobId,
    protocol: 'v1',
    phase,
    state: v1State(phase, 1),
    calls_made: 0,
    topic: 't',
    max_rounds: 1,
    roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
    frozen_roster: {
      deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null,
      degraded: [], participants: [{ id: 'a', transport: 'mock' }],
    },
    updated_at: 't0',
  });

  it('writes boundary checkpoints during a run and deletes at terminal settlement', async () => {
    const jobStore = new FileJobStore(join(dir, 'jobs.json'));
    const checkpointStore = new FileCheckpointStore(join(dir, 'checkpoints.json'));
    const manager = new JobManager(mockConfig, { jobStore, checkpointStore });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const spy = vi.spyOn(MockProvider.prototype, 'chat').mockImplementationOnce(() => gate.then(() => 'late reply'));
    try {
      const started = manager.start({ question: 'checkpoint me' });
      // Preflight checkpoint lands before the first model call (which is gated).
      const deadline = Date.now() + 5000;
      for (;;) {
        const found = (() => { try { return checkpointStore.load(); } catch { return []; } })();
        if (found.some((c) => c.job_id === started.id)) break;
        if (Date.now() > deadline) throw new Error('preflight checkpoint never landed');
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(checkpointStore.load().find((c) => c.job_id === started.id)?.phase).toBe('preflight');
      expect(manager.get(started.id)?.checkpoint?.phase).toBe('preflight');
      release();
      const finished = await waitTerminal(manager, started.id);
      expect(['completed', 'partial', 'blocked', 'failed']).toContain(finished.status);
      // Settlement deleted the checkpoint and cleared the summary.
      expect(checkpointStore.load().some((c) => c.job_id === started.id)).toBe(false);
      expect(finished.checkpoint).toBeUndefined();
      expect(new FileJobStore(join(dir, 'jobs.json')).load().find((j) => j.id === started.id)?.checkpoint).toBeUndefined();
    } finally {
      spy.mockRestore();
      release();
    }
  });

  it('startup reconciliation deletes checkpoints of terminal jobs, keeps others', () => {
    const jobStore = new FileJobStore(join(dir, 'jobs.json'));
    const checkpointStore = new FileCheckpointStore(join(dir, 'checkpoints.json'));
    jobStore.save([v1Job('j-done')]);
    checkpointStore.save([cpFor('j-done', 'round:1'), cpFor('j-live', 'round:1')]);
    new JobManager(mockConfig, { jobStore, checkpointStore });
    expect(checkpointStore.load().map((c) => c.job_id)).toEqual(['j-live']);
  });

  it('eviction keeps a job whose checkpoint delete fails, evicts one whose delete succeeds', async () => {
    const path = join(dir, 'jobs.json');
    const jobs = Array.from({ length: 101 }, (_, i) => v1Job(`j${i}`));
    writeFileSync(path, JSON.stringify({ schema_version: 1, jobs }));
    const real = new FileCheckpointStore(join(dir, 'checkpoints.json'));
    const failing = {
      load: () => real.load(),
      save: (cps: Checkpoint[]) => real.save(cps),
      delete: (id: string) => { if (id === 'j1') throw new Error('delete failed (injected)'); real.delete(id); },
    };
    const manager = new JobManager(mockConfig, { jobStore: new FileJobStore(path), checkpointStore: failing });
    // j1 is the oldest in memory after the constructor's newest-100 trim.
    // Its checkpoint is written AFTER construction: this simulates a job
    // whose own settlement delete failed (startup reconciliation would
    // have removed a pre-existing one, since j1 is terminal on disk).
    real.save([cpFor('j1', 'round:1')]);
    const started = manager.start({ question: 'evict me' });
    await waitTerminal(manager, started.id);
    const saved = new FileJobStore(path).load().map((j) => j.id);
    expect(saved).toContain('j1'); // retained: checkpoint delete failed
    expect(saved).toContain(started.id);
    expect(real.load().map((c) => c.job_id)).toContain('j1');
    expect(real.load().some((c) => c.job_id === started.id)).toBe(false);

    // Same setup with a working delete: the candidate is evicted with its checkpoint.
    const dir2 = mkdtempSync(join(tmpdir(), 'witan-persist-'));
    try {
      const path2 = join(dir2, 'jobs.json');
      writeFileSync(path2, JSON.stringify({ schema_version: 1, jobs }));
      const real2 = new FileCheckpointStore(join(dir2, 'checkpoints.json'));
      const manager2 = new JobManager(mockConfig, { jobStore: new FileJobStore(path2), checkpointStore: real2 });
      real2.save([cpFor('j1', 'round:1')]);
      const started2 = manager2.start({ question: 'evict me too' });
      await waitTerminal(manager2, started2.id);
      const saved2 = new FileJobStore(path2).load().map((j) => j.id);
      expect(saved2).not.toContain('j1');
      expect(real2.load().map((c) => c.job_id)).not.toContain('j1');
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

describe('checkpoint writes honor the shutdown write-disable (item 4 slice 1)', () => {
  it('a timed-out shutdown blocks eviction deletes and settlement saves', async () => {
    const path = join(dir, 'jobs.json');
    const jobs = Array.from({ length: 101 }, (_, i) => v1Job(`j${i}`));
    writeFileSync(path, JSON.stringify({ schema_version: 1, jobs }));
    const checkpointStore = new FileCheckpointStore(join(dir, 'checkpoints.json'));
    const manager = new JobManager(mockConfig, { jobStore: new FileJobStore(path), checkpointStore });
    // Post-construction checkpoint for the oldest in-memory job (j1):
    // its eviction at the next settlement must not write after disable.
    checkpointStore.save([{
      schema_version: 1, job_id: 'j1', protocol: 'v1', phase: 'round:1', state: v1State('round:1', 1),
      calls_made: 0, topic: 't', max_rounds: 1,
      roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
      frozen_roster: {
        deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null,
        degraded: [], participants: [{ id: 'a', transport: 'mock' }],
      },
      updated_at: 't0',
    }]);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ready = new Promise<void>((r) => { entered = r; });
    const spy = vi.spyOn(MockProvider.prototype, 'chat').mockImplementationOnce(() => {
      entered();
      return gate.then(() => 'late reply');
    });
    try {
      const started = manager.start({ question: 'shutdown me' });
      await ready; // task is hanging in round 1 before shutdown is called
      await manager.shutdown(1); // timer wins (task still hanging): writes permanently disabled
      release();
      // Item 4 slice 3: the aborted run pauses instead of failing.
      await vi.waitFor(() => {
        if (!manager.get(started.id)?.progress.includes('paused for resume')) throw new Error('not paused yet');
      }, { timeout: 5000, interval: 10 });
      expect(manager.get(started.id)?.status).toBe('running');
      // Nothing was written after the timeout: jobs file untouched,
      // the eviction candidate's checkpoint still present, and the
      // paused job's preflight checkpoint (written while enabled) stays
      // because its settlement delete is gated too.
      expect(new FileJobStore(path).load().map((j) => j.id)).toHaveLength(101);
      expect(checkpointStore.load().map((c) => c.job_id)).toContain('j1');
      expect(checkpointStore.load().map((c) => c.job_id)).toContain(started.id);
    } finally {
      spy.mockRestore();
      release();
    }
  });

  it('a checkpoint emitted after a timed-out shutdown is dropped by the sink gate', async () => {
    // Unlike the test above (which hangs in round 1 and aborts before
    // any further checkpoint), this one hangs the SUMMARIZE call: the
    // provider mock ignores the abort signal, so when it resolves after
    // the shutdown timeout the engine reaches emitCheckpointFor
    // ('summarize') with no throwIfAborted in between — the sink gate
    // itself is what must drop the write.
    const checkpointStore = new FileCheckpointStore(join(dir, 'checkpoints.json'));
    const manager = new JobManager(mockConfig, { jobStore: new FileJobStore(join(dir, 'jobs.json')), checkpointStore });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const enteredGate = new Promise<void>((r) => { entered = r; });
    const orig = MockProvider.prototype.chat;
    const spy = vi.spyOn(MockProvider.prototype, 'chat').mockImplementation(function (
      this: MockProvider, ...args: Parameters<MockProvider['chat']>
    ) {
      if (args[1] === SUMMARIZER_PROMPT) {
        entered();
        return gate.then(() => 'mock reply');
      }
      return orig.call(this, ...args);
    });
    try {
      const started = manager.start({ question: 'shutdown me' });
      await enteredGate; // task is hanging in summarize; round:2 already checkpointed
      await manager.shutdown(1); // timer wins (task still hanging): writes permanently disabled
      release();
      // Item 4 slice 3: the aborted run pauses at the verify stage
      // instead of failing.
      await vi.waitFor(() => {
        if (!manager.get(started.id)?.progress.includes('paused for resume')) throw new Error('not paused yet');
      }, { timeout: 5000, interval: 10 });
      expect(manager.get(started.id)?.status).toBe('running');
      // The sink saw the post-shutdown summarize checkpoint and dropped
      // it: the store keeps one checkpoint per job (latest only), so the
      // on-disk entry stays at the last pre-disable boundary (round:2)
      // instead of advancing to summarize — and the settlement save
      // never created a jobs file either.
      expect(checkpointStore.load().filter((c) => c.job_id === started.id).map((c) => c.phase))
        .toEqual(['round:2']);
      expect(existsSync(join(dir, 'jobs.json'))).toBe(false);
    } finally {
      spy.mockRestore();
      release();
    }
  });
});
