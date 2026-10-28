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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { WitanConfig } from '../config/types.js';
import { JobManager } from './jobs.js';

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
