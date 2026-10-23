import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runSmoke } from './test-mcp-client.mjs';
import { launchManaged } from './smoke-process.mjs';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('./test-mcp-client.mjs', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'witan-smoke-regression-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }); });

it('checks built CLI/MCP versions and default v1 from another cwd and removes its temporary config', async () => {
  const result = await execute(process.execPath, [script], {
    cwd: directory, env: { ...process.env, TMPDIR: directory }, timeout: 25000, killSignal: 'SIGKILL',
  });
  expect(result.stdout).toContain(`package / CLI / MCP = ${version}`);
  expect(result.stdout).toContain('default v1, expected partial, 5 mock calls');
  expect(readdirSync(directory)).toEqual([]);
}, 30000);

function fixture(mode: string) {
  const entry = join(directory, 'fake-cli.mjs');
  const pidFile = join(directory, 'server.pid');
  writeFileSync(entry, `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) {
  console.log(${JSON.stringify(mode === 'cli-version' ? '0.0.0-wrong' : version)});
} else {
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  if (${JSON.stringify(mode)} === 'mcp-version') {
    createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
        result: { serverInfo: { name: 'witan', version: '0.0.0-wrong' }, protocolVersion: '2024-11-05' } }) + '\\n');
    });
  } else {
    process.on('SIGTERM', () => {});
    process.stdin.resume();
    setInterval(() => {}, 1000);
  }
}
`);
  return { entry, pidFile };
}

function assertClean(pidFile: string) {
  expect(readdirSync(directory).filter(name => name.startsWith('witan-mcp-smoke-'))).toEqual([]);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
}

it.each(['cli-version', 'mcp-version'])('fails on mismatched %s metadata', async (mode) => {
  const { entry, pidFile } = fixture(mode);
  await expect(runSmoke({ cliPath: entry, tempRoot: directory, log: () => {} })).rejects.toThrow(
    mode === 'cli-version' ? /CLI version must match/ : /0\.0\.0-wrong/);
  if (mode === 'mcp-version') assertClean(pidFile);
  else expect(readdirSync(directory)).toEqual(['fake-cli.mjs']);
});

it.each(['request', 'total'])('bounds the %s deadline and reaps an unresponsive server', async (mode) => {
  const { entry, pidFile } = fixture('hang');
  await expect(runSmoke({ cliPath: entry, tempRoot: directory, log: () => {},
    requestTimeoutMs: mode === 'request' ? 500 : 5000,
    totalTimeoutMs: mode === 'total' ? 1000 : 5000,
  })).rejects.toThrow(mode === 'request' ? /Request timed out: initialize/ : /total deadline/);
  assertClean(pidFile);
}, 10000);

const peer = new URL('./test-fixtures/smoke-cli.mjs', import.meta.url).href;
const reaper = fileURLToPath(new URL('./test-fixtures/smoke-reaper.py', import.meta.url));

function ownedPids() {
  const path = join(directory, 'owned-pids.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { label: string; pid: number }) : [];
}

// A watchdog is rescue for a failing regression, never the mechanism under test.
// The Python wrapper only waitpid()s orphans so PID disappearance is observable.
async function isolatedSmoke(mode: string, options: Record<string, unknown> = {}, abort = false, killFault = '') {
  const entry = join(directory, 'peer.mjs'), host = join(directory, 'host.mjs');
  writeFileSync(entry, `process.env.WITAN_SMOKE_FIXTURE_MODE=${JSON.stringify(mode)};
process.env.WITAN_SMOKE_FIXTURE_DIR=${JSON.stringify(directory)};
await import(${JSON.stringify(peer)});\n`);
  writeFileSync(host, `import {runSmoke} from ${JSON.stringify(new URL('./test-mcp-client.mjs', import.meta.url).href)};
import {appendFileSync} from 'node:fs';
appendFileSync(${JSON.stringify(join(directory, 'owned-pids.jsonl'))},JSON.stringify({label:'host',pid:process.pid})+'\\n');
const controller=new AbortController();
const timer=${abort ? "setTimeout(()=>controller.abort(new Error('External fixture abort')),700)" : 'undefined'};
${killFault ? `const realKill=process.kill.bind(process); let injected=false;
process.kill=(pid,signal)=>{if(pid<0 && ['SIGTERM','SIGKILL'].includes(signal) && (${JSON.stringify(killFault)}==='persistent' || !injected)) {
injected=true; throw Object.assign(new Error('injected kill EPERM'),{code:'EPERM'}); } return realKill(pid,signal); };` : ''}
try { await runSmoke({...${JSON.stringify({ cliPath: entry, tempRoot: directory, requestTimeoutMs: 600, totalTimeoutMs: 4000, ...options })},signal:controller.signal}); }
catch(error) { console.error('HOST FAILED:',error.message); process.exitCode=1; }
finally { clearTimeout(timer); }\n`);
  const child = spawn('python3', [reaper, process.execPath, host], {
    cwd: directory, env: { ...process.env, TMPDIR: directory }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let output = '', error = '', rescued = false, cleanupAfterHostExit = false;
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { error += chunk; });
  // Only the synthetic permanent-EPERM case needs test cleanup. Wait for Python
  // to observe the Node host's real exit first: rescue must not make Node exit.
  const observer = setInterval(() => {
    if (killFault !== 'persistent' || cleanupAfterHostExit || !existsSync(join(directory, 'node-host-exit.txt'))) return;
    cleanupAfterHostExit = true;
    for (const { label, pid } of ownedPids()) if (label === 'mcp' || label === 'version') {
      try { process.kill(-pid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  }, 20);
  const timer = setTimeout(() => {
    rescued = true;
    for (const { pid } of ownedPids().reverse()) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
    }
    child.kill('SIGKILL');
  }, 7000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject); child.once('close', resolve);
    });
    return { code, output, error, rescued, cleanupAfterHostExit };
  } finally { clearTimeout(timer); clearInterval(observer); }
}

function assertNoOwnedProcesses() {
  for (const { pid } of ownedPids()) expect(() => process.kill(pid, 0), `PID ${pid} must be gone`).toThrow();
  expect(readdirSync(directory).filter(name => name.startsWith('witan-mcp-smoke-'))).toEqual([]);
}

it.skipIf(process.platform !== 'linux').each(['final-same-chunk', 'final-next-chunk', 'final-tail', 'final-unmatched'])(
  'R1-01 rejects %s after a valid final response without a success log', async (mode) => {
    const result = await isolatedSmoke(mode);
    expect(result.rescued).toBe(false);
    expect(result.code).toBe(1);
    expect(result.output).not.toContain('MCP smoke passed');
    expect(result.error).toContain('HOST FAILED:');
    expect(result.error).toMatch(/Invalid MCP JSON|unterminated|Unexpected MCP/);
    assertNoOwnedProcesses();
  }, 10000);

it.skipIf(process.platform !== 'linux').each(['early-invalid', 'early-exit', 'failed-result', 'version-tree-error'])(
  'rejects %s and leaves no process or temporary config', async (mode) => {
    const result = await isolatedSmoke(mode);
    expect(result.rescued).toBe(false);
    expect(result.code).toBe(1);
    expect(result.error).toMatch(/Invalid MCP JSON|exited: code=7|Ordinary mock output|Version preflight exited: code=9/);
    expect(result.output).not.toContain('MCP smoke passed');
    assertNoOwnedProcesses();
  }, 10000);

it.skipIf(process.platform !== 'linux').each(['mcp-tree-hang', 'version-tree-hang'])(
  'cleans %s on external Abort and preserves the abort reason', async (mode) => {
    const result = await isolatedSmoke(mode, { requestTimeoutMs: 3000 }, true);
    expect(result.rescued).toBe(false);
    expect(result.code).toBe(1);
    expect(result.error).toContain('External fixture abort');
    expect(result.output).not.toContain('MCP smoke passed');
    assertNoOwnedProcesses();
  }, 10000);

it.skipIf(process.platform !== 'linux').each(['version-output-limit', 'version-stderr-limit'])(
  'bounds %s without buffering indefinitely', async (mode) => {
    const result = await isolatedSmoke(mode);
    expect(result.rescued).toBe(false);
    expect(result.code).toBe(1);
    expect(result.error).toMatch(/Version preflight (stdout|stderr) exceeded 65536 bytes/);
    assertNoOwnedProcesses();
  }, 10000);

it.skipIf(process.platform !== 'linux')('reports a spawn error and closes its handles within the cleanup bound', async () => {
  let failure: NodeJS.ErrnoException | undefined;
  const resource = launchManaged(join(directory, 'nonexistent-executable'), [], {
    label: 'Missing fixture', onFailure: (error: NodeJS.ErrnoException) => { failure ??= error; },
  });
  await resource.exited;
  await resource.cleanup();
  expect(failure?.code).toBe('ENOENT');
  expect(failure?.message).toContain('nonexistent-executable');
  expect(resource.child.stdout.destroyed).toBe(true);
});

it.skipIf(process.platform !== 'linux')('preserves the primary error and reports a kill failure while still reaping the group', async () => {
  const { entry } = fixture('hang');
  const kill = process.kill.bind(process);
  let injected = false;
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid < 0 && signal === 'SIGTERM' && !injected) {
      injected = true;
      throw Object.assign(new Error('injected kill EPERM'), { code: 'EPERM' });
    }
    return kill(pid, signal);
  });
  const error = await runSmoke({ cliPath: entry, tempRoot: directory, log: () => {},
    requestTimeoutMs: 600, totalTimeoutMs: 4000,
  }).catch((error: AggregateError) => error);
  expect(injected).toBe(true);
  expect(error).toBeInstanceOf(AggregateError);
  if (!(error instanceof AggregateError) || !(error.cause instanceof Error)) throw new Error('Expected cleanup error with a cause');
  expect(error.cause.message).toBe('Request timed out: initialize');
  expect(error.message).toMatch(/Request timed out: initialize.*cleanup:.*injected kill EPERM/);
  assertClean(join(directory, 'server.pid'));
}, 10000);

it.skipIf(process.platform !== 'linux').each(['mcp-tree-hang', 'version-tree-hang', 'mcp-exit-tree'])(
  'R1-02 bounds %s and reaps inherited-pipe descendants without watchdog rescue', async (mode) => {
    const result = await isolatedSmoke(mode);
    expect(result.rescued).toBe(false);
    expect(result.code).toBe(1);
    expect(result.output).not.toContain('MCP smoke passed');
    assertNoOwnedProcesses();
  }, 10000);

it.skipIf(process.platform !== 'linux').each(['version-tree-inherited', 'version-tree-closed-stdio'])(
  'R1-02 reaps %s even after a successful version preflight', async (mode) => {
    const result = await isolatedSmoke(mode);
    expect(result.rescued).toBe(false);
    expect(result.code, result.error).toBe(0);
    expect(result.output).toContain('MCP smoke passed');
    assertNoOwnedProcesses();
  }, 10000);

it.skipIf(process.platform !== 'linux')('does not report success when preflight cleanup fails after a valid version', async () => {
  const result = await isolatedSmoke('version-tree-inherited', {}, false, 'once');
  expect(result.rescued).toBe(false);
  expect(result.code).toBe(1);
  expect(result.error).toMatch(/Version preflight cleanup failed:.*injected kill EPERM/);
  expect(result.output).not.toContain('MCP smoke passed');
  assertNoOwnedProcesses();
}, 10000);

it.skipIf(process.platform !== 'linux')('Node host exits on permanent kill denial before test cleanup reaps the denied group', async () => {
  const result = await isolatedSmoke('mcp-tree-hang', {}, false, 'persistent');
  expect(result.rescued).toBe(false);
  expect(result.cleanupAfterHostExit).toBe(true);
  expect(readFileSync(join(directory, 'node-host-exit.txt'), 'utf8')).toBe('1');
  expect(result.code).toBe(1);
  expect(result.error).toMatch(/Request timed out: initialize.*cleanup:.*injected kill EPERM/);
  expect(result.output).not.toContain('MCP smoke passed');
  assertNoOwnedProcesses();
}, 10000);
