/**
 * SIGINT/SIGTERM during `witan deliberate` must abort the run, reap
 * detached CLI children, release the state lock, and exit with the
 * conventional 128+signal status. v2 calls checkAvailability before
 * evidence admission, so a hanging CLI `--version` is an in-run child
 * while the lock is held (v1 would exclude that transport first).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { StateLock } from './persistence/state-dir.js';

let directory: string;
const children: ChildProcess[] = [];
const logs: string[] = [];

const config = (transport = 'mock') => ({
  version: 1,
  participants: { a: { transport } },
  roles: { deliberators: ['a'], summarizer: 'a', verifier: 'a', decider: 'a' },
  deliberation: { max_rounds: 1 },
});

const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : '';
const lines = (path: string): { kind: string; pid: number }[] =>
  read(path).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const namespace = readlinkSync('/proc/self/ns/pid');
      for (const entry of readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name))) {
        try {
          if (readlinkSync(`/proc/${entry}/ns/pid`) !== namespace) continue;
          const status = readFileSync(`/proc/${entry}/status`, 'utf8');
          if (Number(status.match(/^NSpid:\s+(.+)$/m)?.[1].trim().split(/\s+/).at(-1)) === pid) {
            return !/^State:\s+[ZX]/m.test(status);
          }
        } catch { /* process exited during inspection */ }
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function until(predicate: () => boolean, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the deliberate child');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

function reapLogs() {
  for (const logFile of logs) {
    for (const entry of lines(logFile)) {
      if (!entry.pid) continue;
      if (entry.kind === 'version' || entry.kind === 'generate') {
        try { process.kill(-entry.pid, 'SIGKILL'); } catch { /* group already gone */ }
      }
      try { process.kill(entry.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
}

function launch(args: string[], stateDir: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/cli.ts'), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WITAN_STATE_DIR: stateDir, WITAN_STATE_VOLATILE: '0', ...env },
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr!.on('data', (chunk) => { stderr += String(chunk); });
  const closed = new Promise<number | null>((resolvePromise, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolvePromise(code));
  });
  return { child, closed, output: () => ({ stdout, stderr }) };
}

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'witan-cli-interrupt-')); });
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  reapLogs();
  logs.splice(0);
  rmSync(directory, { recursive: true, force: true });
});

describe('deliberate signal handling', () => {
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('%s aborts the run, reaps CLI children, and releases the state lock', async (signal, exitCode) => {
    const stateDir = join(directory, 'state');
    const logFile = join(directory, 'processes.jsonl');
    logs.push(logFile);
    const configFile = join(directory, 'config.json');
    writeFileSync(configFile, JSON.stringify(config('codex-cli')));
    const run = launch(
      ['deliberate', 'should-not-finish', '-c', configFile, '--protocol', 'v2'],
      stateDir,
      {
        CODEX_BIN: resolve('src/test-fixtures/cli-r2.py'),
        WITAN_CLI_TEST_MODE: 'version-hang',
        WITAN_CLI_TEST_LOG: logFile,
        TMPDIR: directory,
      },
    );
    await until(() => lines(logFile).some((entry) => entry.kind === 'grandchild'));
    const lockPath = join(stateDir, 'lock');
    expect(existsSync(lockPath)).toBe(true);
    expect(lines(logFile).every((entry) => alive(entry.pid))).toBe(true);
    process.kill(run.child.pid!, signal);
    const code = await Promise.race([
      run.closed,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error(`deliberate did not exit after ${signal}`)), 12000)),
    ]);
    const { stdout, stderr } = run.output();
    expect(code, `stdout=${stdout}\nstderr=${stderr}`).toBe(exitCode);
    expect(stderr).toContain(`Interrupted by ${signal}; deliberation aborted`);
    expect(stderr).not.toContain('UnhandledPromiseRejection');
    expect(stdout).not.toContain('Status:');
    expect(existsSync(lockPath)).toBe(false);
    expect(lines(logFile).every((entry) => !alive(entry.pid))).toBe(true);
    const lock = StateLock.acquire(stateDir);
    lock.release();
  }, 20000);

  it('prints an async action rejection instead of an unhandled rejection', async () => {
    const stateDir = join(directory, 'state');
    const configFile = join(directory, 'config.json');
    writeFileSync(configFile, JSON.stringify(config()));
    const run = launch(['deliberate', 'q', '-c', configFile, '--rounds', 'nope'], stateDir);
    const code = await Promise.race([
      run.closed,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('deliberate did not exit')), 8000)),
    ]);
    const { stdout, stderr } = run.output();
    expect(code, stderr).toBe(1);
    expect(stderr).toContain('--rounds');
    expect(stderr).not.toContain('UnhandledPromiseRejection');
    expect(stdout).not.toContain('Status:');
    expect(existsSync(join(stateDir, 'lock'))).toBe(false);
  });
});

describe('tune signal handling', () => {
  async function hangServer(): Promise<{ port: number; close: () => Promise<void> }> {
    const sockets = new Set<Socket>();
    const server: Server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('hang server has no port');
    return {
      port: address.port,
      close: () => new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
    };
  }

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('%s aborts the run and releases the state lock', async (signal, exitCode) => {
    const stateDir = join(directory, 'state');
    const hang = await hangServer();
    try {
      const configFile = join(directory, 'config.json');
      writeFileSync(configFile, JSON.stringify({
        version: 1,
        participants: {
          a: { transport: 'openai-compatible', model: 'm', api_key: 'sk-test', base_url: `http://127.0.0.1:${hang.port}/v1` },
        },
        roles: { deliberators: ['a'], summarizer: 'a', verifier: 'a', decider: 'a' },
        deliberation: { max_rounds: 1 },
      }));
      const tasks = join(directory, 'tasks.json');
      const grid = join(directory, 'grid.json');
      writeFileSync(tasks, JSON.stringify([{ id: 't1', topic: 'q?', mustContain: ['x'] }]));
      writeFileSync(grid, JSON.stringify({ maxRounds: [1], efforts: [null] }));
      const run = launch(
        ['tune', '--yes', '-c', configFile, '--tasks', tasks, '--grid', grid, '--out', join(directory, 'out')],
        stateDir,
      );
      const lockPath = join(stateDir, 'lock');
      await until(() => existsSync(lockPath));
      process.kill(run.child.pid!, signal);
      const code = await Promise.race([
        run.closed,
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error(`tune did not exit after ${signal}`)), 12000)),
      ]);
      const { stdout, stderr } = run.output();
      expect(code, `stdout=${stdout}\nstderr=${stderr}`).toBe(exitCode);
      expect(stderr).toContain(`Interrupted by ${signal}; tuning aborted`);
      expect(stderr).not.toContain('UnhandledPromiseRejection');
      expect(stdout).not.toContain('Tuning report saved');
      expect(existsSync(lockPath)).toBe(false);
      const lock = StateLock.acquire(stateDir);
      lock.release();
    } finally {
      await hang.close();
    }
  }, 20000);
});
