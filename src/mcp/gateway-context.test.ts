/**
 * S3 follow-up: the MCP JobManager builds a gateway context per run
 * (via gatewayCreateProvider), so a gateway participant in an MCP job
 * resolves through the host-side context exactly like the CLI paths.
 * Before this wiring, the same job failed at construction with
 * 'transport "gateway" requires a gateway context'.
 *
 * The test runs against a local no-auth upstream (mode: 'none'), so
 * no real credential is needed; the auth dir is still pointed at a
 * temp dir so the store never touches ~/.witan/auth.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { WitanConfig } from '../config/types.js';
import type { Checkpoint } from '../deliberation/checkpoint.js';
import { deliberate } from '../deliberation/protocol.js';
import { deliberateV2 } from '../consensus/protocol.js';
import { getEffortDiagnostic } from '../providers/factory.js';
import { MockProvider } from '../providers/mock.js';
import { gatewayCreateProvider } from '../gateway/create-provider.js';
import { JobManager, type Job } from './jobs.js';

const roundTrip = (cp: Checkpoint): Checkpoint =>
  JSON.parse(JSON.stringify(cp)) as Checkpoint;

function memStores() {
  let jobs: Job[] = [];
  let cps: Checkpoint[] = [];
  return {
    jobStore: {
      load: () => jobs,
      save: (next: Job[]) => { jobs = next; },
    },
    checkpointStore: {
      load: () => cps,
      save: (next: Checkpoint[]) => { cps = next; },
      delete: (id: string) => { cps = cps.filter((c) => c.job_id !== id); },
    },
    _getCps: () => cps,
  };
}

async function captureV1(jobId: string): Promise<Checkpoint> {
  const captured = new Map<string, Checkpoint>();
  const mocks: Record<string, MockProvider> = {
    alice: new MockProvider('alice'),
    bob: new MockProvider('bob'),
  };
  await deliberate('resume me', {
    version: 1,
    participants: { alice: { transport: 'mock' }, bob: { transport: 'mock' } },
    roles: { deliberators: ['alice', 'bob'], decider: 'bob', summarizer: 'bob', verifier: 'alice' },
    deliberation: { max_rounds: 1 },
  }, {
    createProvider: (id: string) => mocks[id],
    checkpointJobId: jobId,
    onCheckpoint: (cp) => { captured.set(cp.phase, roundTrip(cp)); },
  });
  const cp = captured.get('round:1');
  if (!cp) throw new Error(`v1 capture produced no round:1 checkpoint (got ${[...captured.keys()].join(',')})`);
  return cp;
}

async function captureV2(jobId: string): Promise<Checkpoint> {
  const captured = new Map<string, Checkpoint>();
  const proposal = '```json\n' + JSON.stringify({
    direction: 'cache-first',
    proposal: 'cache-first 的详细方案正文。',
    goal: '降低系统 P99 延迟',
    constraints: ['不丢失数据'],
    key_actions: ['部署', '验证'],
    numeric_conditions: ['TTL=60s'],
    applies_when: '读多写少',
    not_applies_when: '强一致场景',
    confidence: 'high',
    key_risks: [{ text: '缓存击穿', severity: 'major' }],
    summary: 'cache-first 摘要。',
  }) + '\n```';
  const mocks: Record<string, MockProvider> = {
    alice: new MockProvider('alice', [proposal]),
    bob: new MockProvider('bob', [proposal]),
    carol: new MockProvider('carol', [proposal]),
  };
  await deliberateV2('resume me v2', {
    version: 1,
    participants: {
      alice: { transport: 'mock' },
      bob: { transport: 'mock' },
      carol: { transport: 'mock' },
    },
    roles: { deliberators: ['alice', 'bob', 'carol'], decider: 'carol', summarizer: 'carol', verifier: 'bob' },
    consensus_v2: { K_select: 1, confirm_window_ms: 5000 },
  } as WitanConfig, {
    createProvider: (id: string) => mocks[id],
    checkpointJobId: jobId,
    onCheckpoint: (cp) => { captured.set(cp.phase, roundTrip(cp)); },
  });
  const cp = captured.get('phase1');
  if (!cp) throw new Error(`v2 capture produced no phase1 checkpoint (got ${[...captured.keys()].join(',')})`);
  return cp;
}

async function until(predicate: () => boolean, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for job settlement');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withUpstream() {
  const hits: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-1', model: 'served-model',
        choices: [{ message: { role: 'assistant', content: 'hello from upstream' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('upstream failed to bind');
  const close = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { hits, port: address.port, close };
}

function gwConfig(port: number, protocol: 'v1' | 'v2'): WitanConfig {
  const base = {
    version: 1,
    connections: {
      local: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'local-auth' },
    },
    auth: { 'local-auth': { mode: 'none' as const } },
    participants: {
      gw: { transport: 'gateway' as const, connection: 'local', model: 'served-model' },
    },
    roles: { deliberators: ['gw'], decider: 'gw', summarizer: 'gw', verifier: 'gw' },
  };
  return protocol === 'v1'
    ? { ...base, deliberation: { max_rounds: 1 } }
    : { ...base, consensus_v2: { K_select: 1, confirm_window_ms: 5000 } } as WitanConfig;
}

async function runGatewayJob(port: number, protocol: 'v1' | 'v2', timeoutMs: number) {
  const manager = new JobManager(() => gwConfig(port, protocol));
  try {
    const job = manager.start({ question: 'q', effort: 'quick', ...(protocol === 'v2' ? { protocol: 'v2' as const } : {}) });
    await until(() => !['running', 'timeout'].includes(job.status), timeoutMs);
    return job;
  } finally {
    await manager.shutdown();
  }
}

it('MCP v1 job with a gateway participant reaches the upstream (no context error)', async () => {
  const { hits, port, close } = await withUpstream();
  const authDir = mkdtempSync(join(tmpdir(), 'witan-gw-auth-'));
  const prev = process.env.WITAN_AUTH_DIR;
  process.env.WITAN_AUTH_DIR = authDir;
  try {
    const job = await runGatewayJob(port, 'v1', 30000);
    expect(['completed', 'partial', 'blocked']).toContain(job.status);
    expect(job.error ?? '').not.toContain('gateway context');
    expect(hits.length).toBeGreaterThan(0);
  } finally {
    if (prev === undefined) delete process.env.WITAN_AUTH_DIR;
    else process.env.WITAN_AUTH_DIR = prev;
    await close();
    rmSync(authDir, { recursive: true, force: true });
  }
}, 60000);

it('regression (astra round 1 P1): a gateway-context construction failure during resume keeps the checkpoint (v1)', async () => {
  const cp = await captureV1('witan-gw-resume-v1');
  const stores = memStores();
  stores.checkpointStore.save([cp]);
  const dir = mkdtempSync(join(tmpdir(), 'witan-gw-auth-'));
  const blocker = join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  const prev = process.env.WITAN_AUTH_DIR;
  process.env.WITAN_AUTH_DIR = join(blocker, 'auth');
  const resumeCfg: WitanConfig = {
    version: 1,
    connections: {
      dummy: { endpoint: 'http://127.0.0.1:9', wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'local-auth' },
    },
    auth: { 'local-auth': { mode: 'none' as const } },
    participants: { alice: { transport: 'mock' }, bob: { transport: 'mock' } },
    roles: { deliberators: ['alice', 'bob'], decider: 'bob', summarizer: 'bob', verifier: 'alice' },
    deliberation: { max_rounds: 1 },
  };
  const manager = new JobManager(() => resumeCfg, stores);
  try {
    manager.resume({ job_id: 'witan-gw-resume-v1' });
    // The job record exists synchronously; only the async preparation
    // failure may delete it — so polling for undefined is meaningful.
    expect(manager.get('witan-gw-resume-v1')).toBeDefined();
    await until(() => manager.get('witan-gw-resume-v1') === undefined, 10000);
    // Preparation failure, not engine failure: the job record is gone
    // (so the host sees checkpointed again and can retry) and the
    // checkpoint itself is untouched.
    expect(stores._getCps().some((c) => c.job_id === 'witan-gw-resume-v1')).toBe(true);
    expect(manager.checkpointedView('witan-gw-resume-v1')?.status).toBe('checkpointed');
  } finally {
    if (prev === undefined) delete process.env.WITAN_AUTH_DIR;
    else process.env.WITAN_AUTH_DIR = prev;
    await manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

it('regression (astra round 1 P1): a gateway-context construction failure during resume keeps the checkpoint (v2)', async () => {
  const cp = await captureV2('witan-gw-resume-v2');
  const stores = memStores();
  stores.checkpointStore.save([cp]);
  const dir = mkdtempSync(join(tmpdir(), 'witan-gw-auth-'));
  const blocker = join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  const prev = process.env.WITAN_AUTH_DIR;
  process.env.WITAN_AUTH_DIR = join(blocker, 'auth');
  const resumeCfg: WitanConfig = {
    version: 1,
    connections: {
      dummy: { endpoint: 'http://127.0.0.1:9', wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'local-auth' },
    },
    auth: { 'local-auth': { mode: 'none' as const } },
    participants: {
      alice: { transport: 'mock' },
      bob: { transport: 'mock' },
      carol: { transport: 'mock' },
    },
    roles: { deliberators: ['alice', 'bob', 'carol'], decider: 'carol', summarizer: 'carol', verifier: 'bob' },
    consensus_v2: { K_select: 1, confirm_window_ms: 5000 },
  } as WitanConfig;
  const manager = new JobManager(() => resumeCfg, stores);
  try {
    manager.resume({ job_id: 'witan-gw-resume-v2' });
    expect(manager.get('witan-gw-resume-v2')).toBeDefined();
    await until(() => manager.get('witan-gw-resume-v2') === undefined, 10000);
    expect(stores._getCps().some((c) => c.job_id === 'witan-gw-resume-v2')).toBe(true);
    expect(manager.checkpointedView('witan-gw-resume-v2')?.status).toBe('checkpointed');
  } finally {
    if (prev === undefined) delete process.env.WITAN_AUTH_DIR;
    else process.env.WITAN_AUTH_DIR = prev;
    await manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

it('regression (astra round 1 P2): the shared factory forwards the loader-saved original effort', async () => {
  const authDir = mkdtempSync(join(tmpdir(), 'witan-gw-auth-'));
  const prev = process.env.WITAN_AUTH_DIR;
  process.env.WITAN_AUTH_DIR = authDir;
  try {
    const fn = gatewayCreateProvider({
      version: 1,
      connections: {
        local: { endpoint: 'http://127.0.0.1:9', wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'local-auth' },
      },
      auth: { 'local-auth': { mode: 'none' as const } },
      participants: { m: { transport: 'mock' } },
      roles: { deliberators: ['m'], decider: 'm', summarizer: 'm', verifier: 'm' },
      deliberation: { max_rounds: 1 },
    });
    expect(fn).toBeDefined();
    // resolveParticipants passes the loader sidecar's original value
    // as the third argument; the wrapper must forward it, not fall
    // back to the (stripped) cfg value.
    const provider = fn!('m', { transport: 'mock' }, 'ultra');
    expect(getEffortDiagnostic(provider)?.requested).toBe('ultra');
  } finally {
    if (prev === undefined) delete process.env.WITAN_AUTH_DIR;
    else process.env.WITAN_AUTH_DIR = prev;
    rmSync(authDir, { recursive: true, force: true });
  }
});

it('regression (astra round 1 P2): one JobManager reuses a single gateway manager across jobs', async () => {
  const { hits, port, close } = await withUpstream();
  const authDir = mkdtempSync(join(tmpdir(), 'witan-gw-auth-'));
  const prev = process.env.WITAN_AUTH_DIR;
  process.env.WITAN_AUTH_DIR = authDir;
  try {
    const manager = new JobManager(() => gwConfig(port, 'v1'));
    try {
      const job1 = manager.start({ question: 'q1', effort: 'quick' });
      await until(() => !['running', 'timeout'].includes(job1.status), 30000);
      expect(['completed', 'partial', 'blocked']).toContain(job1.status);
      const backdoor = manager as unknown as { gatewaySharedCache: Map<string, { store: object; manager: object }> };
      expect(backdoor.gatewaySharedCache.size).toBe(1);
      // Save store AND manager separately (astra round-2 P3): comparing
      // the cache entry object itself is tautological — the map holds
      // the same object by construction.
      const [shared] = [...backdoor.gatewaySharedCache.values()];
      const hitsAfterJob1 = hits.length;
      expect(hitsAfterJob1).toBeGreaterThan(0);
      const job2 = manager.start({ question: 'q2', effort: 'quick' });
      await until(() => !['running', 'timeout'].includes(job2.status), 30000);
      // The second job must itself settle AND reach the upstream: a
      // bare cumulative hits assertion could be satisfied by job1 alone.
      expect(['completed', 'partial', 'blocked']).toContain(job2.status);
      expect(hits.length).toBeGreaterThan(hitsAfterJob1);
      expect(backdoor.gatewaySharedCache.size).toBe(1);
      const [shared2] = [...backdoor.gatewaySharedCache.values()];
      expect(shared2.store).toBe(shared.store);
      expect(shared2.manager).toBe(shared.manager);
    } finally {
      await manager.shutdown();
    }
  } finally {
    if (prev === undefined) delete process.env.WITAN_AUTH_DIR;
    else process.env.WITAN_AUTH_DIR = prev;
    await close();
    rmSync(authDir, { recursive: true, force: true });
  }
}, 60000);

it('MCP v2 job with a gateway participant reaches the upstream (no context error)', async () => {
  const { hits, port, close } = await withUpstream();
  const authDir = mkdtempSync(join(tmpdir(), 'witan-gw-auth-'));
  const prev = process.env.WITAN_AUTH_DIR;
  process.env.WITAN_AUTH_DIR = authDir;
  try {
    const job = await runGatewayJob(port, 'v2', 30000);
    expect(['completed', 'partial', 'blocked']).toContain(job.status);
    expect(job.error ?? '').not.toContain('gateway context');
    expect(hits.length).toBeGreaterThan(0);
  } finally {
    if (prev === undefined) delete process.env.WITAN_AUTH_DIR;
    else process.env.WITAN_AUTH_DIR = prev;
    await close();
    rmSync(authDir, { recursive: true, force: true });
  }
}, 60000);
