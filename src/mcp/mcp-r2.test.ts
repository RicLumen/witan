import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JobManager } from './jobs.js';
import { MockProvider } from '../providers/mock.js';
import type { WitanConfig } from '../config/types.js';

let directory: string;
let sequence = 0;
const servers: { child: ChildProcess; closed: Promise<number | null>; pidFile: string; logFile: string }[] = [];
const config = (): WitanConfig => ({ version: 1, participants: { a: { transport: 'mock' } },
  roles: { deliberators: ['a'], summarizer: 'a', verifier: 'a', decider: 'a' }, deliberation: { max_rounds: 1 } });
const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : '';
const lines = (path: string): any[] => read(path).split('\n').slice(0, -1).filter(Boolean).map((line) => JSON.parse(line));
async function until(predicate: () => boolean, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for stdio response/process');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function bounded<T>(promise: Promise<T>, ms = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Process did not finish within deadline')), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    const namespace = readlinkSync('/proc/self/ns/pid');
    for (const entry of readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name))) {
      try {
        if (readlinkSync(`/proc/${entry}/ns/pid`) !== namespace) continue;
        const status = readFileSync(`/proc/${entry}/status`, 'utf8');
        if (Number(status.match(/^NSpid:\s+(.+)$/m)?.[1].trim().split(/\s+/).at(-1)) === pid) return !/^State:\s+[ZX]/m.test(status);
      } catch { /* process exited during inspection */ }
    }
    return true;
  } catch { return false; }
}

function launch(mode?: string) {
  const prefix = join(directory, String(sequence++));
  const output = `${prefix}.out`, error = `${prefix}.err`, logFile = `${prefix}.log`, pidFile = `${prefix}.pid`;
  const configFile = `${prefix}.json`; writeFileSync(configFile, JSON.stringify(config()));
  const args = mode ? [resolve('src/test-fixtures/mcp-r2.mjs')]
    : [resolve('src/cli.ts'), 'mcp', '-c', configFile];
  const child = spawn('python3', [resolve('src/test-fixtures/stdio-bridge-r2.py'), output, error,
    process.execPath, '--import', 'tsx', ...args], {
    // WITAN_STATE_DIR: the real CLI (mcp mode) does durable startup and
    // persists jobs/quota — never let a test child loose on the user's
    // default state dir. WITAN_STATE_VOLATILE is pinned off so an ambient
    // opt-in cannot silently bypass the durable path under test.
    env: { ...process.env, TMPDIR: directory, WITAN_STATE_DIR: join(directory, 'state'), WITAN_STATE_VOLATILE: '0', WITAN_CLI_TEST_MODE: mode ?? 'reply', WITAN_CLI_TEST_LOG: logFile, WITAN_MCP_TEST_PID: pidFile },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  child.stderr!.resume(); child.stdin!.on('error', () => {});
  const closed = new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  servers.push({ child, closed, pidFile, logFile });
  const send = (request: unknown) => child.stdin!.write(JSON.stringify(request) + '\n');
  const reply = async (id: string | number) => {
    await until(() => lines(output).some((entry) => entry.id === id));
    return lines(output).find((entry) => entry.id === id);
  };
  return { child, closed, send, reply, output, error, logFile, pidFile };
}

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'witan-mcp-r2-')); });
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.child.stdin?.end();
    try { await bounded(server.closed, 3000); } catch {
      const pid = Number(read(server.pidFile));
      if (pid) try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      server.child.kill('SIGKILL'); await bounded(server.closed);
    }
    for (const entry of lines(server.logFile)) if (entry.pid) {
      try { process.kill(-entry.pid, 'SIGKILL'); } catch { /* no live group */ }
    }
  }
  rmSync(directory, { recursive: true, force: true }); vi.restoreAllMocks();
});

describe('R04/R06 actual MCP stdio transport', () => {
  it('rejects null/fractional/nonfinite IDs and continues serving integer IDs and notifications', async () => {
    const server = launch();
    for (const id of [null, 1.5, {}, [], true]) server.send({ jsonrpc: '2.0', id, method: 'ping' });
    server.child.stdin!.write('{"jsonrpc":"2.0","id":1e309,"method":"ping"}\n');
    for (const method of ['ping', 'tools/list', 'tools/call', 'unknown']) server.send({ jsonrpc: '2.0', method });
    server.send({ jsonrpc: '2.0', id: 0, method: 'ping' }); await server.reply(0);
    const replies = lines(server.output);
    expect(replies).toHaveLength(7);
    expect(replies.slice(0, 6).every((entry) => entry.id === null && entry.error.code === -32600)).toBe(true);
    expect(replies[6]).toEqual({ jsonrpc: '2.0', id: 0, result: {} });
    server.child.stdin!.end(); expect(await bounded(server.closed)).toBe(0);
  }, 15000);

  it('rejects status job_id coercions even when an array contains a real ID', async () => {
    const server = launch();
    server.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'deliberate', arguments: { question: 'q', effort: 'quick' } } });
    const jobId = JSON.parse((await server.reply(1)).result.content[0].text).job_id;
    expect(jobId).toMatch(/^witan-/);
    let id = 2;
    for (const job_id of [[jobId], null, 1, {}, '', '   ']) {
      server.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'deliberation_status', arguments: { job_id } } });
      const response = await server.reply(id++);
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toContain('job_id must be a non-empty string');
    }
    server.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'deliberation_status', arguments: { job_id: jobId } } });
    expect(JSON.parse((await server.reply(id)).result.content[0].text).job_id).toBe(jobId);
    server.send({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'deliberation_status', arguments: [jobId] } });
    expect((await server.reply(id)).error.code).toBe(-32602);
  }, 15000);
});

describe('R03 shutdown cancels business work and all managed trees', () => {
  for (const mode of ['tree', 'version-hang']) {
    it.each(['EOF', 'SIGINT', 'SIGTERM'])(`${mode}: %s waits for cleanup and starts no later stage`, async (trigger) => {
      const server = launch(mode);
      server.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'deliberate', arguments: { question: 'q', effort: 'quick' } } });
      await server.reply(1);
      await until(() => lines(server.logFile).some((entry) => entry.kind === 'grandchild'));
      if (trigger === 'EOF') server.child.stdin!.end();
      else process.kill(Number(read(server.pidFile)), trigger as NodeJS.Signals);
      const code = await bounded(server.closed);
      expect(code, `bridge=${server.child.pid}, server=${read(server.pidFile)}, signal=${server.child.signalCode}, stderr=${read(server.error)}`).toBe(0);
      expect(read(server.error)).toContain(`shutdown (${trigger === 'EOF' ? 'stdin EOF' : trigger})`);
      const events = lines(server.logFile);
      expect(events.some((entry) => entry.kind === 'post-stage')).toBe(false);
      expect(events.filter((entry) => entry.pid).every((entry) => !alive(entry.pid))).toBe(true);
      expect(readdirSync(directory).filter((name) => name.startsWith('witan-delib-'))).toEqual([]);
    }, 15000);
  }

  it('rejects new jobs immediately after shutdown begins', async () => {
    const manager = new JobManager(config);
    const job = manager.start({ question: 'q' });
    const pending = manager.shutdown();
    expect(() => manager.start({ question: 'later' })).toThrow(/shutting down/);
    await pending;
    // Item 4 slice 3: a shutdown-aborted run pauses instead of failing.
    expect(job.status).toBe('running'); expect(job.progress).toContain('paused for resume');
  });
});

it('R06 quota_group aliases share their account ledger across concurrent jobs', async () => {
  const calls = vi.spyOn(MockProvider.prototype, 'chat');
  const manager = new JobManager(() => {
    const input = config();
    input.participants = { a: { transport: 'mock', quota: { rpd: 1 }, quota_group: 'account' },
      b: { transport: 'mock', quota: { rpd: 1 }, quota_group: 'account' } };
    input.roles.deliberators = ['a', 'b']; return input;
  });
  const jobs = [manager.start({ question: 'q', effort: 'quick' }), manager.start({ question: 'q', effort: 'quick' })];
  await until(() => jobs.every((job) => !['running', 'timeout'].includes(job.status)));
  expect(calls).toHaveBeenCalledTimes(1);
  expect(jobs.reduce((total, job) => total + (job.result?.callsMade ?? 0), 0)).toBe(1);
  await manager.shutdown();
});

it('R15 CLI rejects numeric prefixes and enforces the round boundary', async () => {
  const file = join(directory, 'config.json'); writeFileSync(file, JSON.stringify(config()));
  for (const rounds of ['2junk', '1.9', '2e2', '0', '11', '2']) {
    const output = join(directory, `${rounds}.json`), errorFile = join(directory, `${rounds}.err`);
    const fd = openSync(errorFile, 'w');
    try {
      const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/cli.ts'), 'deliberate', 'q', '-c', file, '--rounds', rounds, '-o', output],
        // The deliberate CLI holds the state lock and charges the durable
        // quota ledger: point it at the per-test state dir, never the
        // user's default one, and pin the volatile opt-in off so the
        // durable path (and the quota.json assertion below) cannot be
        // silently bypassed by the ambient environment.
        { stdio: ['ignore', fd, fd], env: { ...process.env, WITAN_STATE_DIR: join(directory, 'state'), WITAN_STATE_VOLATILE: '0' } });
      const code = await bounded(new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); }));
      if (rounds === '2') {
        expect(code).toBe(0); expect(JSON.parse(read(output)).rounds).toHaveLength(2);
        // The successful run really used the pointed state dir: its quota
        // charges were persisted there, not in the default state dir.
        expect(existsSync(join(directory, 'state', 'quota.json'))).toBe(true);
      }
      else { expect(code).not.toBe(0); expect(read(errorFile)).toContain('--rounds'); expect(existsSync(output)).toBe(false); }
    } finally { closeSync(fd); }
  }
}, 20000);
