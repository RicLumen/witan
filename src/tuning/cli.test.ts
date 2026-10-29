import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WitanConfig } from '../config/types.js';
import {
  estimateCallUpperBound,
  loadTasksFile,
  parseGridFile,
  runTuneCommand,
} from './cli.js';

function baseConfig(): WitanConfig {
  return {
    version: 1,
    participants: { alice: { transport: 'mock' }, bob: { transport: 'mock' } },
    roles: { deliberators: ['alice', 'bob'], decider: 'bob', summarizer: 'bob', verifier: 'alice' },
    deliberation: { max_rounds: 1 },
  };
}

describe('tune CLI helpers', () => {
  it('parses grid files, null means default effort', () => {
    expect(parseGridFile({ maxRounds: [1, 2], efforts: [null, 'high'] })).toEqual({
      maxRounds: [1, 2],
      efforts: [undefined, 'high'],
    });
    expect(parseGridFile({})).toEqual({ maxRounds: [1, 2, 3], efforts: [undefined] });
    expect(() => parseGridFile({ maxRounds: [0], efforts: [null] })).toThrow('1..10');
    expect(() => parseGridFile({ maxRounds: [11], efforts: [null] })).toThrow('1..10');
    expect(() => parseGridFile({ maxRounds: [1.5], efforts: [null] })).toThrow('1..10');
    expect(() => parseGridFile({ maxRounds: [], efforts: [null] })).toThrow('non-empty');
    expect(() => parseGridFile({ maxRounds: [1], efforts: ['  '] })).toThrow('strings or null');
    expect(() => parseGridFile({ maxRounds: [1], efforts: [42] })).toThrow('strings or null');
    // Explicit null FIELDS are rejected, not silently replaced by defaults
    // (null is only the per-element "no effort" marker inside efforts).
    expect(() => parseGridFile({ maxRounds: null, efforts: [null] })).toThrow('non-empty array');
    expect(() => parseGridFile({ maxRounds: [1], efforts: null })).toThrow('non-empty array');
  });

  it('loads task files with shape checks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-'));
    const good = join(dir, 'tasks.json');
    writeFileSync(good, JSON.stringify([{ id: 't1', topic: 'q?', mustContain: ['a'] }]));
    expect(loadTasksFile(good)).toHaveLength(1);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify([{ id: 't1', topic: 'q?' }]));
    expect(() => loadTasksFile(bad)).toThrow('mustContain');
    const notArray = join(dir, 'not-array.json');
    writeFileSync(notArray, JSON.stringify({ id: 't1' }));
    expect(() => loadTasksFile(notArray)).toThrow('JSON array');
  });

  it('estimates the call upper bound', () => {
    // 4 cells (2 rounds x 2 efforts) * 3 tasks * (2 deliberators * 2 max rounds + 3) = 84.
    expect(estimateCallUpperBound({ maxRounds: [1, 2], efforts: [undefined, 'high'] }, 3, 2)).toBe(84);
  });
});

describe('runTuneCommand', () => {
  it('writes report.md + report.json with mock providers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-'));
    const outDir = join(dir, 'out');
    const tasksPath = join(dir, 'tasks.json');
    writeFileSync(tasksPath, JSON.stringify([
      { id: 't1', topic: 'q one?', mustContain: ['zzz-no-match'] },
    ]));
    const gridPath = join(dir, 'grid.json');
    writeFileSync(gridPath, JSON.stringify({ maxRounds: [1], efforts: [null] }));
    const { reportPath, jsonPath } = await runTuneCommand({
      tasksPath,
      gridPath,
      outDir,
      baseConfig: baseConfig(),
      mock: true,
    });
    const md = readFileSync(reportPath, 'utf-8');
    expect(md).toMatch('# 实测调优报告');
    expect(md).toMatch('另行走兼容性决策');
    const json = JSON.parse(readFileSync(jsonPath, 'utf-8')) as { cells: { taskCount: number }[]; corpusVersion: string };
    expect(json.cells).toHaveLength(1);
    expect(json.cells[0].taskCount).toBe(1);
    expect(json.corpusVersion).toBe('file:tasks.json');
  }, 60000);

  it('refuses real runs when confirmation is declined', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-'));
    await expect(runTuneCommand({
      outDir: join(dir, 'out'),
      baseConfig: baseConfig(),
      confirm: async () => false,
    })).rejects.toThrow('aborted');
  });

  it('runs real-path providers after confirmation (mock transports, no quota)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-tune-'));
    const gridPath = join(dir, 'grid.json');
    writeFileSync(gridPath, JSON.stringify({ maxRounds: [1], efforts: [null] }));
    const prevDir = process.env.WITAN_STATE_DIR;
    const prevVolatile = process.env.WITAN_STATE_VOLATILE;
    process.env.WITAN_STATE_DIR = join(dir, 'state');
    delete process.env.WITAN_STATE_VOLATILE;
    try {
      const { reportPath } = await runTuneCommand({
        gridPath,
        outDir: join(dir, 'out'),
        baseConfig: baseConfig(),
        confirm: async () => true,
      });
      expect(readFileSync(reportPath, 'utf-8')).toMatch('# 实测调优报告');
    } finally {
      if (prevDir === undefined) delete process.env.WITAN_STATE_DIR;
      else process.env.WITAN_STATE_DIR = prevDir;
      if (prevVolatile === undefined) delete process.env.WITAN_STATE_VOLATILE;
      else process.env.WITAN_STATE_VOLATILE = prevVolatile;
    }
  }, 60000);
});
