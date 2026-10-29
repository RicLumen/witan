/**
 * `witan tune` CLI（ROADMAP 第 8 项切片 2）：读任务集 + 网格配置，
 * 跑调优网格，写 report.md + report.json。
 *
 * 安全门：真实模型运行前打印分发次数上界并要求确认（--yes 跳过，
 * --mock 不耗额度故不确认；非交互终端且无 --yes 时拒绝执行，
 * 避免静默烧额度）。
 *
 * 确认之后、第一次模型调用之前持有与 deliberate / MCP 相同的状态
 * 锁，并把整网的调用记入同一本 quota 账本。--mock 不持锁、不记账；
 * WITAN_STATE_VOLATILE=1 不持锁、不落盘，但本次进程内仍共用内存账本。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ParticipantConfig, WitanConfig } from '../config/types.js';
import type { AIProvider } from '../providers/types.js';
import { QuotaLedger } from '../deliberation/scheduler.js';
import { gatewayCreateProvider } from '../gateway/create-provider.js';
import { ensureStateDir } from '../persistence/durable-fs.js';
import { PersistenceHealth } from '../persistence/health.js';
import { isVolatileOptIn, resolveStateDir, StateLock } from '../persistence/state-dir.js';
import { FileQuotaStore } from '../persistence/stores.js';
import { createProvider as factoryCreateProvider } from '../providers/factory.js';
import { MockProvider } from '../providers/mock.js';
import { abortError, throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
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

async function promptConfirm(question: string, signal?: AbortSignal): Promise<boolean> {
  throwIfAborted(signal);
  if (!process.stdin.isTTY) {
    throw new Error('refusing real-model tuning on a non-interactive terminal without --yes');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let settled = false;
  try {
    const answer = await new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(abortError(signal));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      rl.question(`${question} [y/N] `, (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      });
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
  /** 中断整网（CLI 的 SIGINT/SIGTERM）。确认提示也会因此停下。 */
  signal?: AbortSignal;
  /**
   * 调用方接管状态锁，在本函数返回之后再释放（CLI 要先收割
   * 子进程）。未提供时，本函数在完成、失败和中断路径自己释放。
   */
  onLock?: (lock: { release(): void }) => void;
}

/**
 * --mock：不记账。volatile：进程内一本内存账，不碰状态目录。
 * 其余：持锁并使用 durable quota.json。锁在确认通过之后才拿，
 * 拒绝执行或配置错误不会占住写者。
 */
async function withTuneLedger<T>(
  opts: TuneCliOptions,
  fn: (ledger: QuotaLedger | undefined) => Promise<T>,
): Promise<T> {
  if (opts.mock) return fn(undefined);
  if (isVolatileOptIn()) return fn(new QuotaLedger());
  const dir = resolveStateDir();
  ensureStateDir(dir);
  const lock = StateLock.acquire(dir);
  let handedOff = false;
  try {
    const health = new PersistenceHealth('durable');
    const ledger = new QuotaLedger({
      persistence: new FileQuotaStore(join(dir, 'quota.json'), health),
      health,
    });
    if (opts.onLock) {
      opts.onLock(lock);
      handedOff = true;
    }
    return await fn(ledger);
  } finally {
    if (!handedOff) lock.release();
  }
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
      opts.signal,
    );
    if (!confirmed) throw new Error('tune aborted by user');
  }
  throwIfAborted(opts.signal);
  // Same wiring as deliberate: gateway participants need the host
  // context. A connection-less config keeps the default factory.
  // Built after the confirmation gate, and only once the state lock
  // is held, so a declined or lock-blocked run does not open the
  // credential store.
  return withTuneLedger(opts, async (ledger) => {
    const createProvider: (id: string, cfg: ParticipantConfig) => AIProvider = opts.mock
      ? (id) => new MockProvider(id)
      : (gatewayCreateProvider(opts.baseConfig) ?? factoryCreateProvider);
    const report = await withAbortSignal(opts.signal, () => runTuningGrid({
      tasks,
      grid,
      baseConfig: opts.baseConfig,
      createProvider,
      corpusVersion,
      witanVersion,
      ledger,
      signal: opts.signal,
    }));
    throwIfAborted(opts.signal);
    mkdirSync(opts.outDir, { recursive: true });
    const reportPath = join(opts.outDir, 'report.md');
    const jsonPath = join(opts.outDir, 'report.json');
    writeFileSync(reportPath, renderReportMarkdown(report));
    writeFileSync(jsonPath, JSON.stringify(report, null, 2));
    return { reportPath, jsonPath };
  });
}
