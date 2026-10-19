import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runSmoke } from './test-mcp-client.mjs';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('./test-mcp-client.mjs', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'witan-smoke-regression-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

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
