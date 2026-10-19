/** Bounded, mock-only CLI metadata and MCP stdio smoke, runnable from any cwd. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const defaultCliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const packagePath = new URL('../package.json', import.meta.url);
const execute = promisify(execFile);
const properties = ['question', 'context', 'constraints', 'candidates', 'effort', 'max_duration_ms', 'protocol'];

// Optional entry/deadlines allow regression tests to exercise a stalled or incompatible server.
export async function runSmoke({ cliPath = defaultCliPath, requestTimeoutMs = 3000,
  totalTimeoutMs = 20000, tempRoot = tmpdir(), signal, log = console.log } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new Error('Smoke interrupted'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const deadline = setTimeout(() => controller.abort(new Error('Smoke total deadline exceeded')), totalTimeoutMs);
  let directory, server, closed;
  let closing = false;
  let passed = false;
  let failure;
  let buffer = '';
  let msgId = 0;
  const pending = new Map();
  const fail = (error) => {
    failure ??= error;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(failure); }
    pending.clear();
  };
  const onAbort = () => fail(controller.signal.reason);
  controller.signal.addEventListener('abort', onAbort, { once: true });
  function send(method, params) {
    controller.signal.throwIfAborted();
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = ++msgId;
      const timer = setTimeout(() => fail(new Error('Request timed out: ' + method)), requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  const call = async (name, args) => {
    const response = await send('tools/call', { name, arguments: args });
    assert.ok(!response.error, JSON.stringify(response.error));
    assert.ok(!response.result.isError, JSON.stringify(response.result));
    return JSON.parse(response.result.content[0].text);
  };
  try {
    controller.signal.throwIfAborted();
    const { version } = JSON.parse(await readFile(packagePath, 'utf8'));
    const cli = await execute(process.execPath, [cliPath, '--version'], {
      timeout: requestTimeoutMs, signal: controller.signal, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    });
    assert.equal(cli.stdout.trim(), version, 'CLI version must match package.json');
    directory = await mkdtemp(join(tempRoot, 'witan-mcp-smoke-'));
    const config = join(directory, 'config.yaml');
    await writeFile(config, [
      'version: 1', 'participants:', '  m1: { transport: mock }', '  m2: { transport: mock }',
      'roles:', '  deliberators: [m1, m2]', '  decider: m1', '  summarizer: m1', '  verifier: m2',
      'deliberation: { max_rounds: 1 }', '',
    ].join('\n'));
    controller.signal.throwIfAborted();
    server = spawn(process.execPath, [cliPath, 'mcp', '-c', config], { stdio: ['pipe', 'pipe', 'inherit'] });
    closed = new Promise((resolve) => {
      server.once('error', (error) => { fail(error); resolve(); });
      server.once('close', (code, signal) => {
        if (!closing) fail(new Error('MCP exited early: code=' + code + ', signal=' + signal));
        resolve();
      });
    });
    server.stdin.on('error', fail);
    server.stdout.setEncoding('utf8');
    server.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const response = JSON.parse(line);
          const entry = pending.get(response.id);
          if (entry) {
            pending.delete(response.id);
            clearTimeout(entry.timer);
            entry.resolve(response);
          }
        } catch (error) { fail(new Error('Invalid MCP JSON: ' + error.message)); }
      }
    });
    const init = await send('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'witan-smoke', version: '1' },
    });
    assert.deepEqual(init.result.serverInfo, { name: 'witan', version });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    log('Versions match: package / CLI / MCP = ' + version);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await send('tools/list');
    assert.deepEqual(list.result.tools.map((tool) => tool.name).sort(), ['deliberate', 'deliberation_status']);
    const tool = list.result.tools.find((tool) => tool.name === 'deliberate');
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), [...properties].sort());
    assert.deepEqual(tool.inputSchema.required, ['question']);
    assert.deepEqual(tool.inputSchema.properties.protocol.enum, ['v1', 'v2']);
    const unknown = await send('tools/call', { name: 'deliberation_status', arguments: { job_id: 'nope' } });
    assert.equal(unknown.result.isError, true);
    assert.match(unknown.result.content[0].text, /Unknown job_id/);
    const missing = await send('tools/call', { name: 'deliberate', arguments: {} });
    assert.equal(missing.result.isError, true);
    // Omit protocol to protect the MCP default v1 contract.
    const started = await call('deliberate', {
      question: 'Should the MCP server use async jobs?', context: 'Tool calls may take minutes.',
      constraints: ['must not block the host'],
      candidates: [{ label: 'async jobs' }, { label: 'sync with timeout' }], effort: 'quick',
    });
    assert.equal(started.status, 'running');
    assert.match(started.job_id, /^witan-/);
    let final;
    do {
      await delay(100, undefined, { signal: controller.signal });
      final = await call('deliberation_status', { job_id: started.job_id });
    } while (['running', 'timeout'].includes(final.status));
    assert.deepEqual(Object.keys(final).sort(), ['job_id', 'status', 'progress', 'started_at', 'finished_at',
      'protocol', 'topic', 'conclusion', 'confidence', 'dissent', 'action_items', 'participants',
      'stages', 'calls_made', 'parse_errors', 'verification_status'].sort());
    assert.equal(final.job_id, started.job_id);
    assert.equal(final.protocol, 'v1');
    assert.equal(final.status, 'partial', 'Ordinary mock output must expose its parse failures');
    assert.equal(final.calls_made, 5);
    assert.ok(final.parse_errors.length > 0);
    assert.deepEqual(final.action_items, []);
    passed = true;
  } finally {
    closing = true;
    clearTimeout(deadline);
    controller.abort(new Error('Smoke finished'));
    controller.signal.removeEventListener('abort', onAbort);
    signal?.removeEventListener('abort', abort);
    try {
      if (server) {
        // EOF first; escalate only for this mock server, which creates no provider children.
        server.stdin.end();
        async function waitForClose(ms) {
          let timer;
          try { return await Promise.race([closed.then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), ms); })]); }
          finally { clearTimeout(timer); }
        }
        if (!await waitForClose(1000)) {
          server.kill('SIGTERM');
          if (!await waitForClose(500)) {
            server.kill('SIGKILL');
            assert.ok(await waitForClose(1000), 'MCP child did not exit after SIGKILL');
          }
        }
        if (passed) assert.equal(server.exitCode, 0, 'MCP must exit cleanly after EOF');
      }
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
  log('MCP smoke passed: default v1, expected partial, 5 mock calls, no real model requests');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Smoke interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  runSmoke({ signal: controller.signal }).catch((error) => {
    console.error('MCP SMOKE FAILED:', error.message);
    process.exitCode = 1;
  }).finally(() => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  });
}
