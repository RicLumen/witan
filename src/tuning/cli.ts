/**
 * `witan tune` CLI（ROADMAP 第 8 项切片 2）：读任务集 + 网格配置，
 * 跑调优网格，写 report.md + report.json。
 *
 * 安全门：真实模型运行前打印分发次数上界并要求确认（--yes 跳过，
 * --mock 不耗额度故不确认；非交互终端且无 --yes 时拒绝执行，
 * 避免静默烧额度）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ParticipantConfig, WitanConfig } from '../config/types.js';
import type { AIProvider } from '../providers/types.js';
import { gatewayCreateProvider } from '../gateway/create-provider.js';
import { createProvider as factoryCreateProvider } from '../providers/factory.js';
import { MockProvider } from '../providers/mock.js';
import { version as witanVersion } from '../version.js';
import { CORPUS_VERSION, TUNING_CORPUS_V1 } from './corpus.js';
import { renderReportMarkdown } from './report.js';
import { runTuningGrid } from './runner.js';
import type { TuningGrid, TuningTask } from './types.js';

export const DEFAULT_GRID: TuningGrid = { maxRounds: [1, 2, 3], efforts: [undefined] };

/** 网格文件格式：efforts 用 null 表示“不填档位”（JSON 无 undefined）。 */
export function parseGridFile(raw: unknown): TuningGrid {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('grid file must be a JSON object {maxRounds, efforts}');
  }
  const o = raw as Record<string, unknown>;
  // Only a MISSING key falls back to the default: an explicit null field
  // must fail array validation below, not silently become the default
  // grid (null is only the per-element "no effort" marker inside efforts).
  const maxRoundsRaw = o.maxRounds === undefined ? DEFAULT_GRID.maxRounds : o.maxRounds;
  const effortsRaw = o.efforts === undefined ? DEFAULT_GRID.efforts : o.efforts;
  if (!Array.isArray(maxRoundsRaw) || maxRoundsRaw.length === 0) {
    throw new Error('grid.maxRounds must be a non-empty array');
  }
  if (!Array.isArray(effortsRaw) || effortsRaw.length === 0) {
    throw new Error('grid.efforts must be a non-empty array');
  }
  const maxRounds = maxRoundsRaw.map((n) => {
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > 10) {
      throw new Error(`grid.maxRounds entries must be integers 1..10, got ${JSON.stringify(n)}`);
    }
    return n;
  });
  const efforts = effortsRaw.map((e) => {
    // null (JSON) and undefined (JS default grid) both mean "no effort set".
    if (e === null || e === undefined) return undefined;
    if (typeof e !== 'string' || e.trim() === '') {
      throw new Error(`grid.efforts entries must be strings or null, got ${JSON.stringify(e)}`);
    }
    return e;
  });
  return { maxRounds, efforts };
}

export function loadTasksFile(path: string): TuningTask[] {
  const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
  if (!Array.isArray(raw)) throw new Error(`tasks file must be a JSON array: ${path}`);
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`tasks[${i}] must be an object`);
    }
    const t = item as Record<string, unknown>;
    if (typeof t.id !== 'string' || typeof t.topic !== 'string' || !Array.isArray(t.mustContain)) {
      throw new Error(`tasks[${i}] must have string id/topic and array mustContain`);
    }
  }
  return raw as TuningTask[];
}

/**
 * 分发次数上界：格点数 × 任务数 × 单运行上界（ deliberators × 最大轮数
 * + summarize/verify/decide 各 1）。是上界而非预测（失败、提前终止
 * 只会更少），仅用于确认提示。
 */
export function estimateCallUpperBound(grid: TuningGrid, taskCount: number, deliberatorCount: number): number {
  const cells = grid.maxRounds.length * grid.efforts.length;
  const perRun = deliberatorCount * Math.max(...grid.maxRounds) + 3;
  return cells * taskCount * perRun;
}

async function promptConfirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new Error('refusing real-model tuning on a non-interactive terminal without --yes');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(`${question} [y/N] `, resolve);
    });
    return answer.trim().toLowerCase() === 'y';
  } finally {
    rl.close();
  }
}

export interface TuneCliOptions {
  tasksPath?: string;
  gridPath?: string;
  outDir: string;
  baseConfig: WitanConfig;
  mock?: boolean;
  yes?: boolean;
  /** 测试注入；默认走交互确认。 */
  confirm?: () => Promise<boolean>;
}

export async function runTuneCommand(opts: TuneCliOptions): Promise<{ reportPath: string; jsonPath: string }> {
  const tasks = opts.tasksPath ? loadTasksFile(opts.tasksPath) : TUNING_CORPUS_V1;
  const corpusVersion = opts.tasksPath ? `file:${basename(opts.tasksPath)}` : CORPUS_VERSION;
  const grid = opts.gridPath ? parseGridFile(JSON.parse(readFileSync(opts.gridPath, 'utf-8')) as unknown) : DEFAULT_GRID;
  if (!opts.mock && !opts.yes) {
    const upper = estimateCallUpperBound(grid, tasks.length, opts.baseConfig.roles.deliberators.length);
    const confirmed = opts.confirm ? await opts.confirm() : await promptConfirm(
      `Tuning grid: ${grid.maxRounds.length * grid.efforts.length} cells × ${tasks.length} tasks, ` +
      `up to ~${upper} model calls (upper bound). Proceed?`,
    );
    if (!confirmed) throw new Error('tune aborted by user');
  }
  // Same wiring as deliberate: gateway participants need the host
  // context. A connection-less config keeps the default factory.
  // Built after the confirmation gate so a declined run does not open
  // the credential store.
  const createProvider: (id: string, cfg: ParticipantConfig) => AIProvider = opts.mock
    ? (id) => new MockProvider(id)
    : (gatewayCreateProvider(opts.baseConfig) ?? factoryCreateProvider);
  const report = await runTuningGrid({
    tasks,
    grid,
    baseConfig: opts.baseConfig,
    createProvider,
    corpusVersion,
    witanVersion,
  });
  mkdirSync(opts.outDir, { recursive: true });
  const reportPath = join(opts.outDir, 'report.md');
  const jsonPath = join(opts.outDir, 'report.json');
  writeFileSync(reportPath, renderReportMarkdown(report));
  writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  return { reportPath, jsonPath };
}
