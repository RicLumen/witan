import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { TokenManager } from '../../auth/token-manager.js';
import type { CredentialRecord, CredentialStorePort, CredentialTransaction } from '../../auth/types.js';
import { createGatewayClient } from '../../gateway/client.js';
import { compileRoutes } from '../../gateway/routes.js';
import { getProfile } from '../../gateway/profiles.js';
import { managerToInjector } from '../../gateway/token-injector.js';
import { createProvider } from '../factory.js';
import { GatewayApiProvider, GatewayUpstreamError } from './gateway.js';
import { formatReceipt } from '../../deliberation/output.js';

/** In-memory port holding one oauth record with an account id. */
class SingleStore implements CredentialStorePort {
  constructor(private readonly record: CredentialRecord) {}
  load(): CredentialRecord | undefined {
    return JSON.parse(JSON.stringify(this.record)) as CredentialRecord;
  }
  async withExclusive<T>(_ref: unknown, op: (tx: CredentialTransaction) => Promise<T>): Promise<T> {
    const current = this.load()!;
    return op({ record: current, commit: async () => {} });
  }
  syncCredentialsDir(): void {}
}

function oauthRecord(): CredentialRecord {
  return {
    schemaVersion: 1,
    revision: 1,
    credentialVersion: 'v1',
    providerProfile: 'codex',
    state: 'ready',
    value: {
      kind: 'oauth', accessToken: 'at-1', refreshToken: 'rt-1',
      accountId: 'acc-credential', expiresAt: '2027-01-01T00:00:00.000Z',
    },
  };
}

interface Upstream {
  hits: Array<{ method: string | undefined; path: string | undefined; auth: string | undefined; account: string | undefined; body: string }>;
  behavior: (hit: number) => { status: number; body: string; headers?: Record<string, string> };
}

async function withUpstream(behavior: Upstream['behavior']) {
  const up: Upstream = { hits: [], behavior };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      up.hits.push({
        method: req.method,
        path: req.url,
        auth: req.headers.authorization,
        account: typeof req.headers['chatgpt-account-id'] === 'string' ? req.headers['chatgpt-account-id'] : undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const { status, body, headers } = behavior(up.hits.length);
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('upstream failed to bind');
  const close = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { up, port: address.port, close };
}

function chatOk(model: string) {
  return JSON.stringify({
    id: 'chatcmpl-1', model,
    choices: [{ message: { role: 'assistant', content: 'hello from upstream' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
}

describe('gateway API provider (S3 production wiring)', () => {
  it('chats through the host-held credential and reports attempts + reported model', async () => {
    const { up, port, close } = await withUpstream(() => ({ status: 200, body: chatOk('served-model') }));
    try {
      const store = new SingleStore(oauthRecord());
      const manager = new TokenManager(store, { now: () => Date.parse('2026-10-27T09:00:00.000Z') });
      const profile = getProfile('openai-chat-v1');
      const table = compileRoutes(`http://127.0.0.1:${port}`, profile);
      // The generic chat profile declares no identity headers; pass one
      // explicitly here to exercise the credential-identity injection.
      const client = createGatewayClient({
        table,
        auth: managerToInjector(manager, { store: 'witan', id: 'v1' }, 'bearer', ['chatgpt-account-id']),
        stripHeaders: ['chatgpt-account-id'],
      });
      const provider = new GatewayApiProvider({
        name: 'gw-1', model: 'requested-model', client,
        endpoint: `http://127.0.0.1:${port}`,
        incomingPath: '/v1/chat/completions',
        checkConnection: async () => ({ available: true }),
      });
      const reply = await provider.chatWithReceipt([{ role: 'user', content: 'hi' }], undefined, {});
      expect(reply.text).toBe('hello from upstream');
      expect(reply.receipt.requestedModel).toBe('requested-model');
      expect(reply.receipt.reportedModel).toBe('served-model');
      expect(reply.receipt.usage).toMatchObject({ input: 10, output: 5, basis: 'reported' });
      expect(reply.receipt.attempts).toBe(1);
      expect(reply.receipt.source).toBe('gateway');
      expect(reply.receipt.upstreamReported).toBeUndefined();
      expect(up.hits).toHaveLength(1);
      expect(up.hits[0].auth).toBe('Bearer at-1');
      // The credential's account id wins; the caller never sent one here.
      expect(up.hits[0].account).toBe('acc-credential');
      expect(JSON.parse(up.hits[0].body)).toMatchObject({ model: 'requested-model' });
    } finally {
      await close();
    }
  });

  it('factory wires a gateway participant from a declared connection and rejects the rest', async () => {
    const { up, port, close } = await withUpstream((hit) => hit === 1
      ? { status: 401, body: '{"error":"expired"}' }
      : { status: 200, body: chatOk('served') });
    try {
      const store = new SingleStore(oauthRecord());
      const manager = new TokenManager(store, {
        now: () => Date.parse('2026-10-27T09:00:00.000Z'),
        refreshers: { codex: { refresh: async () => ({ accessToken: 'at-2', expiresAt: '2027-01-01T00:00:00.000Z' }) } },
      });
      const ctx = {
        connections: {
          gw: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
        },
        auth: { 'gw-auth': { mode: 'credential' as const, scheme: 'bearer', credential_ref: { store: 'witan' as const, id: 'v1' } } },
        store, manager,
      };
      // Missing context / connection / model fail loudly.
      expect(() => createProvider('g', { transport: 'gateway', connection: 'gw', model: 'm' })).toThrow(/gateway context/);
      expect(() => createProvider('g', { transport: 'gateway', model: 'm' }, undefined, ctx)).toThrow(/requires a "connection"/);
      expect(() => createProvider('g', { transport: 'gateway', connection: 'gw' }, undefined, ctx)).toThrow(/requires a "model"/);
      expect(() => createProvider('g', { transport: 'gateway', connection: 'nope', model: 'm' }, undefined, ctx)).toThrow(/not declared/);
      const provider = createProvider('g', { transport: 'gateway', connection: 'gw', model: 'm' }, undefined, ctx);
      expect(provider.transport).toBe('gateway');
      expect(provider.toolPolicy).toBe('disabled');
      // 401 + replay: the provider regenerates the body, so the second
      // send succeeds and the receipt reports two attempts.
      const reply = await provider.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
      expect(reply.text).toBe('hello from upstream');
      expect(reply.receipt.attempts).toBe(2);
      expect(up.hits).toHaveLength(2);
      expect(up.hits[1].auth).toBe('Bearer at-2');
      expect(await provider.checkAvailability()).toEqual({ available: true });
    } finally {
      await close();
    }
  });

  it('throws a structured error carrying attempts on the second 401', async () => {
    const { up, port, close } = await withUpstream(() => ({ status: 401, body: '{"error":"expired"}' }));
    try {
      const store = new SingleStore(oauthRecord());
      const manager = new TokenManager(store, {
        now: () => Date.parse('2026-10-27T09:00:00.000Z'),
        refreshers: { codex: { refresh: async () => ({ accessToken: 'at-2', expiresAt: '2027-01-01T00:00:00.000Z' }) } },
      });
      const ctx = {
        connections: {
          gw: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
        },
        auth: { 'gw-auth': { mode: 'credential' as const, scheme: 'bearer', credential_ref: { store: 'witan' as const, id: 'v1' } } },
        store, manager,
      };
      const provider = createProvider('g', { transport: 'gateway', connection: 'gw', model: 'm' }, undefined, ctx);
      const err = await provider.chatWithReceipt!([{ role: 'user', content: 'hi' }]).then(
        () => null,
        (e: unknown) => e
      );
      expect(err).toBeInstanceOf(GatewayUpstreamError);
      expect((err as GatewayUpstreamError).code).toBe('UPSTREAM_AUTH_REJECTED');
      expect((err as GatewayUpstreamError).status).toBe(401);
      expect((err as GatewayUpstreamError).attempts).toBe(2);
      expect(up.hits).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it('factory rejects non-chat wire protocols instead of misrouting them', async () => {
    const store = new SingleStore(oauthRecord());
    const manager = new TokenManager(store, { now: () => Date.parse('2026-10-27T09:00:00.000Z') });
    const ctx = {
      connections: {
        rx: { endpoint: 'http://127.0.0.1:9', wire_protocol: 'responses', route_profile: 'codex-responses-v1', auth_ref: 'rx-auth' },
      },
      auth: { 'rx-auth': { mode: 'credential' as const, scheme: 'bearer', credential_ref: { store: 'witan' as const, id: 'v1' } } },
      store, manager,
    };
    expect(() => createProvider('g', { transport: 'gateway', connection: 'rx', model: 'm' }, undefined, ctx))
      .toThrow(/only the chat wire protocol/);
  });

  it('factory gateway participant reports receipt source gateway', async () => {
    const { up, port, close } = await withUpstream(() => ({ status: 200, body: chatOk('served') }));
    try {
      const store = new SingleStore(oauthRecord());
      const manager = new TokenManager(store, { now: () => Date.parse('2026-10-27T09:00:00.000Z') });
      const ctx = {
        connections: {
          gw: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
        },
        auth: { 'gw-auth': { mode: 'credential' as const, scheme: 'bearer', credential_ref: { store: 'witan' as const, id: 'v1' } } },
        store, manager,
      };
      const provider = createProvider('g', { transport: 'gateway', connection: 'gw', model: 'm' }, undefined, ctx);
      const reply = await provider.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
      expect(reply.receipt.source).toBe('gateway');
      // The transport value is authoritative. A declaration cannot relabel it.
      const direct = createProvider('g', { transport: 'gateway', connection: 'gw', model: 'm', receipt_source: 'direct' }, undefined, ctx);
      expect((await direct.chatWithReceipt!([{ role: 'user', content: 'hi' }])).receipt.source).toBe('gateway');
      const unknown = createProvider('g', { transport: 'gateway', connection: 'gw', model: 'm', receipt_source: 'unknown' }, undefined, ctx);
      expect((await unknown.chatWithReceipt!([{ role: 'user', content: 'hi' }])).receipt.source).toBe('gateway');
      expect(up.hits).toHaveLength(3);
    } finally {
      await close();
    }
  });

  it('copies upstream_reported and leaves it unset when the body has no boolean', async () => {
    const { port, close } = await withUpstream((hit) => ({
      status: 200,
      body: hit === 1
        ? JSON.stringify({
          id: 'c1', model: 'requested-model', upstream_reported: false,
          choices: [{ message: { role: 'assistant', content: 'hello from upstream' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        })
        : JSON.stringify({
          id: 'c2',
          choices: [{ message: { role: 'assistant', content: 'hello from upstream' } }],
          upstream_reported: 'no',
        }),
    }));
    try {
      const store = new SingleStore(oauthRecord());
      const manager = new TokenManager(store, { now: () => Date.parse('2026-10-27T09:00:00.000Z') });
      const ctx = {
        connections: {
          gw: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
        },
        auth: { 'gw-auth': { mode: 'credential' as const, scheme: 'bearer', credential_ref: { store: 'witan' as const, id: 'v1' } } },
        store, manager,
      };
      const proved = createProvider('g', { transport: 'gateway', connection: 'gw', model: 'requested-model', receipt_source: 'direct' }, undefined, ctx);
      const first = await proved.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
      expect(first.receipt.source).toBe('gateway');
      expect(first.receipt.reportedModel).toBe('requested-model');
      expect(first.receipt.upstreamReported).toBe(false);
      const omitted = createProvider('g2', { transport: 'gateway', connection: 'gw', model: 'requested-model' }, undefined, ctx);
      const second = await omitted.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
      expect(second.receipt.source).toBe('gateway');
      expect(second.receipt.reportedModel).toBeNull();
      expect(second.receipt.upstreamReported).toBeUndefined();
    } finally {
      await close();
    }
  });

  it('chat receipt copies X-Magpie-Provider and X-Magpie-Model without calling quotas', async () => {
    const { up, port, close } = await withUpstream(() => ({
      status: 200,
      body: chatOk('served-model'),
      headers: { 'X-Magpie-Provider': 'codex', 'X-Magpie-Model': 'codex/gpt-6.1-sol' },
    }));
    try {
      const store = new SingleStore(oauthRecord());
      const manager = new TokenManager(store, { now: () => Date.parse('2026-10-27T09:00:00.000Z') });
      const ctx = {
        connections: {
          gw: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
        },
        auth: { 'gw-auth': { mode: 'credential' as const, scheme: 'bearer', credential_ref: { store: 'witan' as const, id: 'v1' } } },
        store, manager,
      };
      const provider = createProvider('g', { transport: 'gateway', connection: 'gw', model: 'requested-model' }, undefined, ctx);
      const reply = await provider.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
      expect(await provider.checkAvailability()).toEqual({ available: true });
      expect(reply.receipt.reportedModel).toBe('served-model');
      expect(reply.receipt.gatewayReported).toEqual({ provider: 'codex', model: 'codex/gpt-6.1-sol' });
      expect(reply.receipt.source).toBe('gateway');
      const line = formatReceipt('round 1 g', reply.receipt)!;
      expect(line).toContain('网关所报 provider codex / model codex/gpt-6.1-sol');
      expect(line).not.toMatch(/已证实|无 fallback|换模型|上游已报/);
      expect(up.hits.map((hit) => `${hit.method} ${hit.path}`)).toEqual([
        'POST /v1/chat/completions',
      ]);
      expect(up.hits.some((hit) => hit.path?.includes('quota'))).toBe(false);
    } finally {
      await close();
    }
  });

  it('aborts a stalled upstream when the call deadline elapses', async () => {
    let closed = false;
    const server = createServer((req) => {
      req.on('close', () => { closed = true; });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('upstream failed to bind');
    const profile = getProfile('openai-chat-v1');
    const client = createGatewayClient({
      table: compileRoutes(`http://127.0.0.1:${address.port}`, profile),
      auth: {
        acquire: async () => ({ credentialVersion: 'none', apply: () => {} }),
        afterUnauthorized: async () => { throw new Error('no-auth connection cannot refresh'); },
      },
    });
    const provider = new GatewayApiProvider({
      name: 'gw-stall',
      model: 'm',
      client,
      endpoint: `http://127.0.0.1:${address.port}`,
      incomingPath: '/v1/chat/completions',
      checkConnection: async () => ({ available: true }),
      timeoutMs: 50,
    });
    try {
      await expect(provider.chatWithReceipt([{ role: 'user', content: 'hi' }])).rejects.toThrow(/timed out after 50ms/);
      const until = Date.now() + 1000;
      while (!closed && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      expect(closed).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
