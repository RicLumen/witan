/**
 * Tune shares the durable quota ledger and the state lock with
 * deliberate and the MCP server. Daily exhaustion blocks the rest of
 * the grid instead of recording those cells as errors, and every exit
 * path releases the lock.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WitanConfig } from '../config/types.js';
import { QuotaExceededError, QuotaLedger } from '../deliberation/scheduler.js';
import { FileQuotaStore } from '../persistence/stores.js';
import { StateLock } from '../persistence/state-dir.js';
import { MockProvider } from '../providers/mock.js';
import { runTuneCommand } from './cli.js';
import { runTuningGrid } from './runner.js';
import type { TuningTask, TuningTaskRow } from './types.js';

const tasks: TuningTask[] = [
  { id: 't1', topic: 'one?', mustContain: ['nope-1'] },
  { id: 't2', topic: 'two?', mustContain: ['nope-2'] },
  { id: 't3', topic: 'three?', mustContain: ['nope-3'] },
];

function config(rpd: number): WitanConfig {
  return {
    version: 1,
    participants: { a: { transport: 'mock', quota: { rpd }, quota_group: 'acct' } },
    roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
    deliberation: { max_rounds: 1 },
  };
}

function grid() {
  return { maxRounds: [1], efforts: [undefined as string | undefined] };
}

async function withStateEnv<T>(dir: string, fn: () => Promise<T>, volatile = false): Promise<T> {
  const prevDir = process.env.WITAN_STATE_DIR;
  const prevVolatile = process.env.WITAN_STATE_VOLATILE;
  process.env.WITAN_STATE_DIR = dir;
  if (volatile) process.env.WITAN_STATE_VOLATILE = '1';
  else delete process.env.WITAN_STATE_VOLATILE;
  try {
    return await fn();
  } finally {
    if (prevDir === undefined) delete process.env.WITAN_STATE_DIR;
    else process.env.WITAN_STATE_DIR = prevDir;
    if (prevVolatile === undefined) delete process.env.WITAN_STATE_VOLATILE;
    else process.env.WITAN_STATE_VOLATILE = prevVolatile;
  }
}

describe('tuning quota ledger', () => {
  it('charges the shared ledger and blocks the remaining cells when the daily quota is exhausted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-quota-'));
    const quotaPath = join(dir, 'quota.json');
    const providers: MockProvider[] = [];
    const report = await runTuningGrid({
      tasks,
      grid: grid(),
      baseConfig: config(2),
      createProvider: (id) => {
        const provider = new MockProvider(id);
        providers.push(provider);
        return provider;
      },
      corpusVersion: 'test',
      ledger: new QuotaLedger({ persistence: new FileQuotaStore(quotaPath) }),
    });
    const rows = report.cells[0].rows;
    const chats = providers.reduce((sum, provider) => sum + provider.calls.length, 0);
    expect(rows.map((row) => row.status)).toEqual(['partial', 'blocked', 'blocked']);
    expect(rows[0].callsMade).toBe(2);
    expect(rows[0].error).toBeUndefined();
    expect(rows[1].callsMade).toBe(0);
    expect(rows[1].error).toBeUndefined();
    expect(rows[2].callsMade).toBe(0);
    expect(rows[2].error).toMatch(/Daily quota exhausted/);
    expect(rows.every((row) => row.status !== 'error')).toBe(true);
    // The third task never starts: a fresh provider is built only for the two that run.
    expect(providers).toHaveLength(2);
    expect(chats).toBe(2);
    const snap = JSON.parse(readFileSync(quotaPath, 'utf8')) as {
      day_counts: Record<string, { count: number }>;
      limits: Record<string, { rpd?: number }>;
    };
    expect(snap.day_counts['group:acct'].count).toBe(2);
    expect(snap.limits['group:acct'].rpd).toBe(2);
    expect(snap.day_counts['participant:a']).toBeUndefined();

    const restored = new QuotaLedger({ persistence: new FileQuotaStore(quotaPath) });
    await expect(restored.acquire('group:acct', { rpd: 2 })).rejects.toThrow(/Daily quota exhausted/);
    const againProviders: MockProvider[] = [];
    const again = await runTuningGrid({
      tasks: [tasks[0]],
      grid: grid(),
      baseConfig: config(2),
      createProvider: (id) => {
        const provider = new MockProvider(id);
        againProviders.push(provider);
        return provider;
      },
      corpusVersion: 'test',
      ledger: new QuotaLedger({ persistence: new FileQuotaStore(quotaPath) }),
    });
    expect(again.cells[0].rows[0].status).toBe('blocked');
    expect(again.cells[0].rows[0].callsMade).toBe(0);
    expect(againProviders.reduce((sum, provider) => sum + provider.calls.length, 0)).toBe(0);
    const after = JSON.parse(readFileSync(quotaPath, 'utf8')) as { day_counts: Record<string, { count: number }> };
    expect(after.day_counts['group:acct'].count).toBe(2);
  }, 60000);

  it('records a thrown daily-quota failure as blocked and does not start the remaining cells', async () => {
    let created = 0;
    const report = await runTuningGrid({
      tasks,
      grid: grid(),
      baseConfig: config(1),
      createProvider: () => {
        created += 1;
        throw new QuotaExceededError('Daily quota exhausted for "group:acct" (rpd=1)');
      },
      corpusVersion: 'test',
    });
    const rows: TuningTaskRow[] = report.cells[0].rows;
    expect(created).toBe(1);
    expect(rows.every((row) => row.status === 'blocked')).toBe(true);
    expect(rows.every((row) => row.error?.includes('Daily quota exhausted'))).toBe(true);
    expect(rows.every((row) => row.status !== 'error')).toBe(true);
  });

  it('a per-deliberation call-budget failure blocks only that cell', async () => {
    let created = 0;
    const report = await runTuningGrid({
      tasks: tasks.slice(0, 2),
      grid: grid(),
      baseConfig: config(1),
      createProvider: (id) => {
        created += 1;
        if (created === 1) throw new QuotaExceededError('Deliberation call budget exhausted (200 calls)');
        return new MockProvider(id);
      },
      corpusVersion: 'test',
    });
    expect(report.cells[0].rows[0].status).toBe('blocked');
    expect(report.cells[0].rows[0].error).toMatch(/call budget/);
    expect(report.cells[0].rows[1].status).not.toBe('error');
    expect(report.cells[0].rows[1].callsMade).toBeGreaterThan(0);
    expect(created).toBe(2);
  }, 60000);

  it('an abort stops the grid instead of recording an error row', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runTuningGrid({
      tasks,
      grid: grid(),
      baseConfig: config(2),
      createProvider: (id) => new MockProvider(id),
      corpusVersion: 'test',
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('tune CLI lock and ledger', () => {
  const tasksPathOf = (dir: string) => {
    const path = join(dir, 'tasks.json');
    writeFileSync(path, JSON.stringify(tasks));
    return path;
  };
  const gridPathOf = (dir: string) => {
    const path = join(dir, 'grid.json');
    writeFileSync(path, JSON.stringify({ maxRounds: [1], efforts: [null] }));
    return path;
  };

  it('persists usage, releases the lock, and a later run stays inside the same cap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-lock-'));
    const stateDir = join(dir, 'state');
    const quotaPath = join(stateDir, 'quota.json');
    const lockPath = join(stateDir, 'lock');
    await withStateEnv(stateDir, async () => {
      const first = await runTuneCommand({
        tasksPath: tasksPathOf(dir),
        gridPath: gridPathOf(dir),
        outDir: join(dir, 'out'),
        baseConfig: config(2),
        confirm: async () => true,
      });
      const report = JSON.parse(readFileSync(first.jsonPath, 'utf8')) as { cells: { rows: TuningTaskRow[] }[] };
      expect(report.cells[0].rows.map((row) => row.status)).toEqual(['partial', 'blocked', 'blocked']);
      expect(existsSync(lockPath)).toBe(false);
      const snap = JSON.parse(readFileSync(quotaPath, 'utf8')) as { day_counts: Record<string, { count: number }> };
      expect(snap.day_counts['group:acct'].count).toBe(2);

      const second = await runTuneCommand({
        tasksPath: tasksPathOf(dir),
        gridPath: gridPathOf(dir),
        outDir: join(dir, 'out-2'),
        baseConfig: config(2),
        confirm: async () => true,
      });
      const again = JSON.parse(readFileSync(second.jsonPath, 'utf8')) as { cells: { rows: TuningTaskRow[] }[] };
      expect(again.cells[0].rows.every((row) => row.status === 'blocked')).toBe(true);
      expect(again.cells[0].rows.every((row) => row.callsMade === 0)).toBe(true);
      const after = JSON.parse(readFileSync(quotaPath, 'utf8')) as { day_counts: Record<string, { count: number }> };
      expect(after.day_counts['group:acct'].count).toBe(2);
      expect(existsSync(lockPath)).toBe(false);
    });
  }, 60000);

  it('keeps the lock for the caller when onLock is set, including when the grid throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-handoff-'));
    const stateDir = join(dir, 'state');
    const lockPath = join(stateDir, 'lock');
    const dup = join(dir, 'tasks.json');
    writeFileSync(dup, JSON.stringify([
      { id: 't', topic: 'q', mustContain: ['a'] },
      { id: 't', topic: 'q', mustContain: ['b'] },
    ]));
    await withStateEnv(stateDir, async () => {
      let held: { release(): void } | undefined;
      await expect(runTuneCommand({
        tasksPath: dup,
        outDir: join(dir, 'out'),
        baseConfig: config(2),
        confirm: async () => true,
        onLock: (lock) => { held = lock; },
      })).rejects.toThrow(/duplicate id/);
      expect(held).toBeDefined();
      expect(existsSync(lockPath)).toBe(true);
      held!.release();
      expect(existsSync(lockPath)).toBe(false);

      await expect(runTuneCommand({
        tasksPath: dup,
        outDir: join(dir, 'out-2'),
        baseConfig: config(2),
        confirm: async () => true,
      })).rejects.toThrow(/duplicate id/);
      expect(existsSync(lockPath)).toBe(false);
    });
  });

  it('refuses a held lock without deleting it, and releases its own lock when quota.json is corrupt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-held-'));
    const stateDir = join(dir, 'state');
    const lockPath = join(stateDir, 'lock');
    const quotaPath = join(stateDir, 'quota.json');
    mkdirSync(stateDir, { recursive: true });
    await withStateEnv(stateDir, async () => {
      const holder = StateLock.acquire(stateDir);
      let handed: { release(): void } | undefined;
      await expect(runTuneCommand({
        outDir: join(dir, 'out'),
        baseConfig: config(2),
        gridPath: gridPathOf(dir),
        confirm: async () => true,
        onLock: (lock) => { handed = lock; },
      })).rejects.toThrow(/locked by pid/);
      expect(handed).toBeUndefined();
      expect(existsSync(lockPath)).toBe(true);
      holder.release();
      expect(existsSync(lockPath)).toBe(false);

      writeFileSync(quotaPath, '{');
      await expect(runTuneCommand({
        outDir: join(dir, 'out-2'),
        baseConfig: config(2),
        gridPath: gridPathOf(dir),
        confirm: async () => true,
        onLock: (lock) => { handed = lock; },
      })).rejects.toThrow(/quota\.json/);
      expect(handed).toBeUndefined();
      expect(readFileSync(quotaPath, 'utf8')).toBe('{');
      expect(existsSync(lockPath)).toBe(false);
    });
  });

  it('mock runs do not take the lock or write the ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-mock-'));
    const stateDir = join(dir, 'state');
    await withStateEnv(stateDir, async () => {
      await runTuneCommand({
        tasksPath: tasksPathOf(dir),
        gridPath: gridPathOf(dir),
        outDir: join(dir, 'out'),
        baseConfig: config(1),
        mock: true,
      });
      expect(existsSync(join(stateDir, 'lock'))).toBe(false);
      expect(existsSync(join(stateDir, 'quota.json'))).toBe(false);
    });
  }, 60000);

  it('volatile mode enforces the in-memory ledger and writes no state files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-volatile-'));
    const stateDir = join(dir, 'state');
    await withStateEnv(stateDir, async () => {
      const { jsonPath } = await runTuneCommand({
        tasksPath: tasksPathOf(dir),
        gridPath: gridPathOf(dir),
        outDir: join(dir, 'out'),
        baseConfig: config(2),
        confirm: async () => true,
      });
      const report = JSON.parse(readFileSync(jsonPath, 'utf8')) as { cells: { rows: TuningTaskRow[] }[] };
      expect(report.cells[0].rows.map((row) => row.status)).toEqual(['partial', 'blocked', 'blocked']);
      expect(existsSync(stateDir)).toBe(false);
    }, true);
  }, 60000);
});
