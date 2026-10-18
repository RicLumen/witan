/** Scripted MCP client test: exercises initialize → tools/list → deliberate → poll status. */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const CONFIG_PATH = '/tmp/witan-mcp-test-config.yaml';
writeFileSync(CONFIG_PATH, `
version: 1
participants:
  m1: { transport: mock }
  m2: { transport: mock }
roles:
  deliberators: [m1, m2]
  decider: m1
  summarizer: m1
  verifier: m2
deliberation: { max_rounds: 1 }
`);

const server = spawn('node', ['/home/hatch/workspace/witan/dist/cli.js', 'mcp', '-c', CONFIG_PATH], {
  stdio: ['pipe', 'pipe', 'inherit'],
});

let msgId = 0;
const pending = new Map();
let buffer = '';

server.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        if (resolve) resolve(msg);
      }
    } catch { /* ignore */ }
  }
});

function send(method, params) {
  return new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function notify(method, params) {
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

async function main() {
  const init = await send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '0.0.1' },
  });
  console.log('initialize:', init.result?.serverInfo?.name, init.result?.protocolVersion);
  notify('notifications/initialized');

  const list = await send('tools/list');
  const names = list.result.tools.map((t) => t.name);
  console.log('tools:', names.join(', '));
  if (!names.includes('deliberate') || !names.includes('deliberation_status')) {
    throw new Error('missing expected tools');
  }

  // Check input schema of deliberate.
  const delib = list.result.tools.find((t) => t.name === 'deliberate');
  const props = Object.keys(delib.inputSchema.properties);
  console.log('deliberate params:', props.join(', '));
  for (const p of ['question', 'context', 'constraints', 'candidates', 'effort', 'max_duration_ms']) {
    if (!props.includes(p)) throw new Error(`missing param: ${p}`);
  }

  // Unknown job → error.
  const bad = await send('tools/call', { name: 'deliberation_status', arguments: { job_id: 'nope' } });
  const badText = bad.result.content[0].text;
  if (!badText.includes('Unknown job_id')) throw new Error('expected unknown job error, got: ' + badText);
  console.log('unknown job_id correctly rejected');

  // Missing question → error.
  const badQ = await send('tools/call', { name: 'deliberate', arguments: {} });
  if (!badQ.result.isError) throw new Error('expected error for missing question');
  console.log('missing question correctly rejected');

  // Happy path: start a job, poll until done.
  const started = await send('tools/call', {
    name: 'deliberate',
    arguments: {
      question: 'Should the MCP server use async jobs?',
      context: 'Tool calls may take minutes.',
      constraints: ['must not block the host'],
      candidates: [{ label: 'async jobs' }, { label: 'sync with timeout' }],
      effort: 'quick',
    },
  });
  const startText = JSON.parse(started.result.content[0].text);
  console.log('job started:', startText.job_id, startText.status);
  if (startText.status !== 'running') throw new Error('expected running');

  // Poll.
  let final = null;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const st = await send('tools/call', {
      name: 'deliberation_status',
      arguments: { job_id: startText.job_id },
    });
    final = JSON.parse(st.result.content[0].text);
    console.log(`poll ${i}: status=${final.status}`);
    if (['completed', 'partial', 'blocked', 'failed'].includes(final.status)) break;
  }
  if (!final || !['completed', 'partial', 'blocked', 'failed'].includes(final.status)) {
    throw new Error('job never finished');
  }
  // Fixed shape check.
  for (const k of ['job_id', 'status', 'conclusion', 'confidence', 'action_items', 'participants', 'stages']) {
    if (!(k in final)) throw new Error(`result missing key: ${k}`);
  }
  console.log('final status:', final.status, '| conclusion:', String(final.conclusion).slice(0, 60));
  console.log('ALL MCP TESTS PASSED');
  server.kill();
  process.exit(0);
}

main().catch((err) => {
  console.error('MCP TEST FAILED:', err.message);
  server.kill();
  process.exit(1);
});
