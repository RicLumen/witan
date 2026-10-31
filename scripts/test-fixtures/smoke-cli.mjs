/** Deliberately faulty CLI/MCP peer for lifecycle regressions; no providers/network. */
import { appendFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const mode = process.env.WITAN_SMOKE_FIXTURE_MODE;
const directory = process.env.WITAN_SMOKE_FIXTURE_DIR;
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const record = (label, pid) => appendFileSync(join(directory, 'owned-pids.jsonl'), JSON.stringify({ label, pid }) + '\n');
const isVersion = process.argv.includes('--version');
record(isVersion ? 'version' : 'mcp', process.pid);
function descendant(stdio = 'inherit') {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { stdio });
  record('descendant', child.pid);
}
if (isVersion) {
  if (mode.startsWith('version-tree')) descendant(mode.includes('closed-stdio') ? 'ignore' : 'inherit');
  if (mode === 'version-tree-hang') {
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
  } else if (mode === 'version-output-limit') {
    process.stdout.write('v'.repeat(70 * 1024));
  } else if (mode === 'version-stderr-limit') {
    process.stderr.write('e'.repeat(70 * 1024));
    console.log(version);
  } else {
    console.log(version);
    process.exit(mode === 'version-tree-error' ? 9 : 0);
  }
} else {
  let ended = false, tailPending = false;
  let assignmentCreated = false, assignmentClosed = false, linkedReceipt = false;
  const input = createInterface({ input: process.stdin });
  const reply = (id, result) => JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n';
  input.on('close', () => {
    ended = true;
    if (!tailPending) process.exit(0);
  });
  input.on('line', (line) => {
    const request = JSON.parse(line), id = request.id, args = request.params?.arguments;
    if (id === undefined) return;
    if (request.method === 'initialize') {
      if (mode === 'mcp-tree-hang' || mode === 'mcp-exit-tree') {
        descendant();
        process.on('SIGTERM', () => {});
        if (mode === 'mcp-exit-tree') process.exit(7);
        // Keep the root alive even after stdin EOF.
        input.removeAllListeners('close');
        setInterval(() => {}, 1000);
        return;
      }
      if (mode === 'early-invalid') { process.stdout.write('INVALID EARLY\n'); return; }
      if (mode === 'early-exit') process.exit(7);
      process.stdout.write(reply(id, { serverInfo: { name: 'witan', version }, protocolVersion: '2024-11-05' }));
    } else if (request.method === 'tools/list') {
      const properties = Object.fromEntries(['question', 'context', 'constraints', 'candidates', 'effort', 'max_duration_ms'].map(name => [name, {}]));
      properties.protocol = { enum: ['v1', 'v2'] };
      process.stdout.write(reply(id, { tools: [
        { name: 'deliberate', inputSchema: { properties, required: ['question'] } },
        { name: 'deliberation_status', inputSchema: { properties: { job_id: {} } } },
        { name: 'resume_deliberation', inputSchema: { properties: { job_id: {} } } },
        { name: 'create_handoff', inputSchema: { properties: { job_id: {} } } },
        { name: 'add_host_action', inputSchema: { properties: { handoff_id: {}, source_action_id: {}, source: {}, host: {} } } },
        { name: 'report_disposition', inputSchema: { properties: { handoff_id: {} } } },
        { name: 'report_receipt', inputSchema: { properties: { handoff_id: {} } } },
        { name: 'create_human_assignment', inputSchema: { properties: { handoff_id: {} } } },
        { name: 'close_human_assignment', inputSchema: { properties: { handoff_id: {} } } },
        { name: 'handoff_status', inputSchema: { properties: { handoff_id: {} } } },
      ] }));
    } else if (request.params?.name === 'create_handoff') {
      process.stdout.write(reply(id, { content: [{ type: 'text', text: JSON.stringify({
        handoff_id: 'h_fixture', digest: 'fixture-digest',
        snapshot: { digest_version: 1, protocol: 'v1', native_status: 'partial', actions: [] }, actions: [],
      }) }] }));
    } else if (request.params?.name === 'add_host_action') {
      process.stdout.write(reply(id, { content: [{ type: 'text', text: JSON.stringify({
        action_key: 'h_fixture:host:smoke-action', source_action_id: 'smoke-action', host_added: true, source: { text: 'Smoke action' },
      }) }] }));
    } else if (request.params?.name === 'report_disposition') {
      process.stdout.write(reply(id, { content: [{ type: 'text', text: JSON.stringify({ seq: 2 }) }] }));
    } else if (request.params?.name === 'report_receipt') {
      if (args?.assignment_id) linkedReceipt = true;
      process.stdout.write(reply(id, { content: [{ type: 'text', text: JSON.stringify({ seq: 3 }) }] }));
    } else if (request.params?.name === 'create_human_assignment') {
      assignmentCreated = true;
      process.stdout.write(reply(id, { content: [{ type: 'text', text: JSON.stringify({
        assignment_id: 'ha-1', manifest_digest: 'fixture-manifest-digest',
        manifest: '# Human Task Manifest\nfixture body\n- Content digest (manifest_digest): fixture-manifest-digest\n',
      }) }] }));
    } else if (request.params?.name === 'close_human_assignment') {
      assignmentClosed = true;
      process.stdout.write(reply(id, { content: [{ type: 'text', text: JSON.stringify({
        record: { assignment_id: 'ha-1' },
        projection: { status: 'closed', closure: { closure_id: 'hc-1', reason: 'completed' }, overdue: false,
          receipts: linkedReceipt ? [{ receipt_id: 'r-2' }] : [] },
      }) }] }));
    } else if (request.params?.name === 'handoff_status') {
      const assignments = assignmentCreated ? [{
        record: { assignment_id: 'ha-1' },
        ...(args?.include_manifests
          ? { manifest: '# Human Task Manifest\nfixture body\n- Content digest (manifest_digest): fixture-manifest-digest\n' }
          : {}),
        projection: { status: assignmentClosed ? 'closed' : 'open', closure: null, overdue: false,
          receipts: linkedReceipt ? [{ receipt_id: 'r-2' }] : [] },
      }] : [];
      process.stdout.write(reply(id, { content: [{ type: 'text', text: JSON.stringify({
        assignments,
        rollup: {
          counts: { actions: 1, reported_actions: 1, receipts: 1, dispositions: 1,
            assignments: assignmentCreated ? 1 : 0,
            open_assignments: assignmentCreated && !assignmentClosed ? 1 : 0,
            overdue_assignments: 0 },
          per_action: [{ action_key: 'h_fixture:host:smoke-action', host_added: true, current_disposition: 'accepted', latest_outcome: 'succeeded', receipt_count: 1, reported: true }],
        },
      }) }] }));
      // final-tail / final-next-chunk: the fault must ride on the LAST
      // response the smoke script reads — now the status read after
      // the assignment is closed — or later replies would terminate
      // the line and mask the EOF fault.
      const isLastRead = assignmentClosed;
      if (mode === 'final-tail' && isLastRead) process.stdout.write('UNTERMINATED TAIL');
      if (mode === 'final-next-chunk' && isLastRead) {
        tailPending = true;
        setTimeout(() => {
          process.stdout.write('INVALID AFTER FINAL\n', () => {
            tailPending = false;
            if (ended) process.exit(0);
          });
        }, 40);
      }
    } else if (args?.job_id === 'nope' || !args?.question && !args?.job_id) {
      process.stdout.write(reply(id, { isError: true, content: [{ type: 'text', text: 'Unknown job_id / missing question' }] }));
    } else if (args?.question) {
      process.stdout.write(reply(id, { content: [{ type: 'text', text: JSON.stringify({ status: 'running', job_id: 'witan-fixture' }) }] }));
    } else {
      const final = { job_id: 'witan-fixture', status: mode === 'failed-result' ? 'failed' : 'partial',
        progress: [], started_at: '', finished_at: '', protocol: 'v1', topic: 'fixture', conclusion: null,
        confidence: 'low', dissent: [], action_items: [], participants: [],
        // v1 projection always includes the run's id → anonymous-label map.
        // This fixture has no deliberators, so the map is empty.
        participant_labels: {},
        stages: [], calls_made: 5,
        parse_errors: ['ordinary mock output'], verification_status: 'failed',
        information_gaps: [], gaps_block_conclusion: false,
        // S1: v1 projection carries receipts (always present, possibly empty).
        receipts: [],
        // S4: settlement-captured pool observations (empty here: the
        // fixture run observes no pools; {} = captured-but-empty).
        quota_pools: {},
        // Runtime spec §5: the effort snapshot rides the outer layer
        // of every deliberation_status result (one mock participant).
        runtime_metadata: [{ participant: 'a', transport: 'mock', model: 'mock', requested: null, effective: null, state: 'unset' }] };
      const line = reply(id, { content: [{ type: 'text', text: JSON.stringify(final) }] });
      if (mode === 'final-same-chunk') process.stdout.write(line + 'INVALID AFTER FINAL\n');
      else if (mode === 'final-tail') process.stdout.write(line); // tail moved to the handoff_status reply (see above)
      else if (mode === 'final-unmatched') process.stdout.write(line + reply(999, {}));
      else process.stdout.write(line); // final-next-chunk: delayed injection moved to the handoff_status reply (see above)
    }
  });
}
