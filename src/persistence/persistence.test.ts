/**
 * Acceptance tests for the persistence spec
 * (docs/architecture/persistence.md). All file-backed tests run
 * against real temporary directories — no mocked filesystem.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobManager, jobToResult, type Job } from '../mcp/jobs.js';
import { QuotaLedger, QuotaExceededError, type QuotaPersistence } from '../deliberation/scheduler.js';
import { HandoffStore } from '../handoff/store.js';
import type { WitanConfig } from '../config/types.js';
import { PersistenceHealth } from './health.js';
import { FileJobStore, FileQuotaStore, type QuotaSnapshot } from './stores.js';
import { HandoffLog, readCommittedLog, type HandoffEvent } from './handoff-log.js';
import { StateLock } from './state-dir.js';
import { openDurableState } from './bootstrap.js';
import { buildStateExport } from './export.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'witan-persist-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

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
    // Persistence lands when the task settles; give the hook a beat.
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(join(dir, 'jobs.json'))).toBe(true);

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
    await new Promise((r) => setTimeout(r, 20));
    expect(finished.result).toBeDefined(); // the observation stands in memory
    expect(health.mode).toBe('failed');
    expect(manager.persistenceAnnotation()).toBe('failed');
    expect(() => manager.start({ question: 'nope' })).toThrow(/persistence failed/);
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
    expect(() => HandoffStore.fromEvents([created, dupeSeq])).toThrow(/not strictly increasing/);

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

describe('bootstrap and export (acceptance 5, 8, 10)', () => {
  const savedEnv = process.env.WITAN_STATE_DIR;
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.WITAN_STATE_DIR;
    else process.env.WITAN_STATE_DIR = savedEnv;
  });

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
});
