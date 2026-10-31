/** Bounded, mock-only CLI metadata and MCP stdio smoke, runnable from any cwd on Linux. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { launchManaged } from './smoke-process.mjs';

const defaultCliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const packagePath = new URL('../package.json', import.meta.url);
const properties = ['question', 'context', 'constraints', 'candidates', 'effort', 'max_duration_ms', 'protocol'];

// Entry/deadlines are optional overrides for testing faulty peers. No model/network calls.
export async function runSmoke({ cliPath = defaultCliPath, requestTimeoutMs = 3000,
  totalTimeoutMs = 20000, tempRoot = tmpdir(), signal, log = console.log } = {}) {
  const controller = new AbortController();
  let failure, directory, server;
  let phase = 'running';
  let buffer = '', msgId = 0;
  let interrupt;
  const interrupted = new Promise(resolve => { interrupt = resolve; });
  const pending = new Map(), resources = new Set(), cleanupErrors = [];
  const fail = error => {
    if (failure) return;
    failure = error instanceof Error ? error : new Error(String(error));
    controller.abort(failure);
    interrupt();
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(failure); }
    pending.clear();
  };
  const abort = () => fail(signal.reason ?? new Error('Smoke interrupted'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const deadline = setTimeout(() => fail(new Error('Smoke total deadline exceeded')), totalTimeoutMs);
  const check = () => {
    if (failure) throw failure;
    if (cleanupErrors.length) throw cleanupErrors[0];
  };
  const healthy = async promise => {
    await Promise.race([promise, interrupted]);
    check();
    return promise;
  };
  const release = async resource => {
    if (!resources.delete(resource)) return;
    try { await resource.cleanup(); } catch (error) { cleanupErrors.push(error); }
  };
  function write(message) {
    check();
    try {
      server.child.stdin.write(JSON.stringify(message) + '\n', error => { if (error) fail(error); });
    } catch (error) { fail(error); }
  }
  function send(method, params) {
    check();
    return new Promise((resolve, reject) => {
      const id = ++msgId;
      const timer = setTimeout(() => fail(new Error('Request timed out: ' + method)), requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      write({ jsonrpc: '2.0', id, method, params });
    });
  }
  function consume(chunk) {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line || failure) continue;
      let response;
      try { response = JSON.parse(line); }
      catch (error) { fail(new Error('Invalid MCP JSON: ' + error.message)); continue; }
      // This tools-only smoke accepts exactly one response per outstanding ID.
      // Unsolicited messages, notifications and duplicate responses fail strictly.
      if (!response || response.jsonrpc !== '2.0' || !pending.has(response.id)) {
        fail(new Error('Unexpected MCP message: ' + line.slice(0, 160)));
        continue;
      }
      const entry = pending.get(response.id);
      pending.delete(response.id);
      clearTimeout(entry.timer);
      entry.resolve(response);
    }
  }
  const call = async (name, args) => {
    const response = await send('tools/call', { name, arguments: args });
    check(); // A later line in the same chunk may have failed after resolving this ID.
    assert.ok(!response.error, JSON.stringify(response.error));
    assert.ok(!response.result.isError, JSON.stringify(response.result));
    return JSON.parse(response.result.content[0].text);
  };
  try {
    check();
    const { version } = JSON.parse(await readFile(packagePath, 'utf8'));
    check();
    const preflight = launchManaged(process.execPath, [cliPath, '--version'], {
      label: 'Version preflight', onFailure: fail,
      onExit: (code, signal) => {
        if (code !== 0) fail(new Error('Version preflight exited: code=' + code + ', signal=' + signal));
      },
    });
    resources.add(preflight);
    const timer = setTimeout(() => fail(new Error('Version preflight timed out')), requestTimeoutMs);
    try { await healthy(preflight.exited); } finally { clearTimeout(timer); }
    await release(preflight); // Includes descendants even after a successful leader exit.
    check();
    assert.equal(preflight.stdout.trim(), version, 'CLI version must match package.json');
    directory = await mkdtemp(join(tempRoot, 'witan-mcp-smoke-'));
    const config = join(directory, 'config.yaml');
    await writeFile(config, [
      'version: 1', 'participants:', '  m1: { transport: mock }', '  m2: { transport: mock }',
      'roles:', '  deliberators: [m1, m2]', '  decider: m1', '  summarizer: m1', '  verifier: m2',
      'deliberation: { max_rounds: 1 }', '',
    ].join('\n'));
    check();
    server = launchManaged(process.execPath, [cliPath, 'mcp', '-c', config], {
      // Hermetic state: the durable-by-default server must not touch
      // the developer's real ~/.witan/state during smoke.
      env: { ...process.env, WITAN_STATE_DIR: join(directory, 'state') },
      label: 'MCP', onFailure: fail, onStdout: consume, onStderr: chunk => process.stderr.write(chunk),
      onExit: (code, signal) => {
        if (phase !== 'draining' || code !== 0) fail(new Error('MCP exited: code=' + code + ', signal=' + signal));
      },
    });
    resources.add(server);
    server.child.stdout.on('end', () => {
      if (buffer.trim()) fail(new Error('MCP stdout has unterminated nonempty data'));
    });
    const init = await send('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'witan-smoke', version: '1' },
    });
    assert.deepEqual(init.result.serverInfo, { name: 'witan', version });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    log('Versions match: package / CLI / MCP = ' + version);
    write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const list = await send('tools/list');
    assert.deepEqual(list.result.tools.map((tool) => tool.name).sort(), ['add_host_action', 'close_human_assignment', 'create_handoff', 'create_human_assignment', 'deliberate', 'deliberation_status', 'handoff_status', 'report_disposition', 'report_receipt', 'resume_deliberation']);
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
      'participant_labels',
      'stages', 'calls_made', 'parse_errors', 'verification_status', 'runtime_metadata',
      // S1: v1 projection carries receipts (requested / reported per stage).
      'receipts',
      // S4: settlement-captured pool observations (empty here: mock run observes no pools).
      'quota_pools',
      'information_gaps', 'gaps_block_conclusion'].sort());
    assert.deepEqual(final.quota_pools, {});
    // Runtime spec §5: the effort snapshot rides the OUTER layer,
    // populated from run preparation (mock participants included).
    assert.ok(Array.isArray(final.runtime_metadata) && final.runtime_metadata.length >= 1,
      'runtime_metadata must carry the preparation snapshot');
    assert.equal(final.job_id, started.job_id);
    assert.equal(final.protocol, 'v1');
    assert.equal(final.status, 'partial', 'Ordinary mock output must expose its parse failures');
    assert.equal(final.calls_made, 5);
    assert.ok(final.parse_errors.length > 0);
    assert.deepEqual(final.action_items, []);
    // Handoff lifecycle over stdio: create → host action → disposition → receipt → status.
    const handoff = await call('create_handoff', { job_id: started.job_id });
    assert.match(handoff.handoff_id, /^h_/);
    assert.equal(handoff.snapshot.native_status, 'partial');
    assert.deepEqual(handoff.actions, []);
    const handoffAgain = await call('create_handoff', { job_id: started.job_id });
    assert.equal(handoffAgain.handoff_id, handoff.handoff_id);
    const added = await call('add_host_action', {
      handoff_id: handoff.handoff_id, source_action_id: 'smoke-action',
      source: { text: 'Smoke action' }, host: 'witan-smoke',
    });
    assert.equal(added.host_added, true);
    assert.equal(added.action_key, `${handoff.handoff_id}:host:smoke-action`);
    await call('report_disposition', {
      handoff_id: handoff.handoff_id, disposition_id: 'd-1', action_key: added.action_key,
      disposition: 'accepted', host: 'witan-smoke', at: '2026-10-22T00:00:00Z',
    });
    const rec = await call('report_receipt', {
      handoff_id: handoff.handoff_id, receipt_id: 'r-1', action_key: added.action_key,
      attempt_id: 'a-1', host: 'witan-smoke', at: '2026-10-22T00:01:00Z', outcome: 'succeeded', evidence: [],
    });
    assert.equal(typeof rec.seq, 'number');
    const hstatus = await call('handoff_status', { handoff_id: handoff.handoff_id });
    assert.deepEqual(hstatus.rollup.counts, { actions: 1, reported_actions: 1, receipts: 1, dispositions: 1, assignments: 0, open_assignments: 0, overdue_assignments: 0 });
    assert.equal(hstatus.rollup.per_action[0].current_disposition, 'accepted');
    assert.equal(hstatus.rollup.per_action[0].latest_outcome, 'succeeded');
    // HIL chain: assignment → manifest → linked receipt → close → projection.
    const assignment = await call('create_human_assignment', {
      handoff_id: handoff.handoff_id, assignment_id: 'ha-1', action_key: added.action_key,
      created_by: 'witan-smoke', at: '2026-10-22T00:02:00Z',
      instructions: 'Do the smoke action in person.',
      risk_notes: [{ category: 'smoke', detail: 'Synthetic risk', source: 'host' }],
    });
    assert.ok(assignment.manifest.includes('# Human Task Manifest'));
    assert.ok(assignment.manifest.includes(assignment.manifest_digest));
    const plainStatus = await call('handoff_status', { handoff_id: handoff.handoff_id });
    assert.equal(plainStatus.assignments.length, 1);
    assert.equal(plainStatus.assignments[0].manifest, undefined);
    assert.deepEqual(
      {
        assignments: plainStatus.rollup.counts.assignments,
        open: plainStatus.rollup.counts.open_assignments,
      },
      { assignments: 1, open: 1 },
    );
    const withManifest = await call('handoff_status', { handoff_id: handoff.handoff_id, include_manifests: true });
    assert.equal(withManifest.assignments[0].manifest, assignment.manifest);
    await call('report_receipt', {
      handoff_id: handoff.handoff_id, receipt_id: 'r-2', action_key: added.action_key,
      attempt_id: 'a-2', host: 'witan-smoke', at: '2026-10-22T00:03:00Z', outcome: 'succeeded',
      evidence: [], assignment_id: 'ha-1',
      human_source: { via: 'human_feedback', confirmations_completed: true },
    });
    const closedView = await call('close_human_assignment', {
      handoff_id: handoff.handoff_id, assignment_id: 'ha-1', closure_id: 'hc-1',
      by: 'witan-smoke', at: '2026-10-22T00:04:00Z', reason: 'completed',
    });
    assert.equal(closedView.projection.status, 'closed');
    assert.equal(closedView.projection.receipts.length, 1);
    const finalStatus = await call('handoff_status', { handoff_id: handoff.handoff_id });
    assert.equal(finalStatus.rollup.counts.open_assignments, 0);
    check();
    phase = 'draining';
  } catch (error) {
    fail(error);
  } finally {
    // Keep failure/abort listeners active while the final output and process group drain.
    for (const resource of resources) await release(resource);
    if (directory) {
      try { await rm(directory, { recursive: true, force: true }); } catch (error) { cleanupErrors.push(error); }
    }
    clearTimeout(deadline);
    signal?.removeEventListener('abort', abort);
  }
  const secondary = cleanupErrors.filter(error => error !== failure);
  if (failure && secondary.length) {
    throw new AggregateError([failure, ...secondary],
      failure.message + '; cleanup: ' + secondary.map(error => error.message).join('; '), { cause: failure });
  }
  if (failure) throw failure;
  if (secondary.length) throw new AggregateError(secondary, 'Smoke cleanup failed: ' + secondary.map(error => error.message).join('; '));
  log('MCP smoke passed: default v1, expected partial, 5 mock calls, no real model requests');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Smoke interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  runSmoke({ signal: controller.signal }).catch(error => {
    console.error('MCP SMOKE FAILED:', error.message);
    process.exitCode = 1;
  }).finally(() => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  });
}
