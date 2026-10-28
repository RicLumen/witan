import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { AuthLease } from '../auth/token-manager.js';
import { createForwarder, GatewayError, type AuthInjector } from './forwarder.js';
import { compileRoutes, type RouteProfile } from './routes.js';

const profile: RouteProfile = {
  id: 'test',
  wireProtocol: 'chat',
  authSchemes: ['bearer'],
  routes: [
    {
      id: 'chat',
      wireProtocol: 'chat',
      incoming: { method: 'POST', path: '/v1/chat' },
      upstream: { method: 'POST', path: '/v1/upstream' },
      queryKeys: [],
      retryOnAuth401: true,
    },
    {
      id: 'noretry',
      wireProtocol: 'chat',
      incoming: { method: 'POST', path: '/v1/noretry' },
      upstream: { method: 'POST', path: '/v1/noretry-up' },
      queryKeys: [],
      retryOnAuth401: false,
    },
  ],
};

async function readText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

interface Stub {
  hits: Array<{ path: string; auth: string | undefined; cookie: string | undefined; account: string | undefined }>;
  behavior: (hit: number) => { status: number; body: string; headers?: Record<string, string> };
}

async function withStub(behavior: Stub['behavior']) {
  const stub: Stub = { hits: [], behavior };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      const accountHeader = req.headers['chatgpt-account-id'];
      stub.hits.push({ path: req.url ?? '', auth: req.headers.authorization, cookie: req.headers.cookie, account: typeof accountHeader === 'string' ? accountHeader : undefined });
      const { status, body, headers } = behavior(stub.hits.length);
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  const table = compileRoutes(`http://127.0.0.1:${address.port}`, profile);
  const close = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { stub, table, close };
}

function stubInjector() {
  let version = 0;
  const state = { acquires: 0, refreshes: 0 };
  const lease = (): AuthLease => ({
    credentialVersion: `v${version}`,
    apply: (h: Record<string, string>) => { h.authorization = `Bearer tok-v${version}`; },
  });
  const auth: AuthInjector = {
    acquire: async () => { state.acquires++; return lease(); },
    afterUnauthorized: async () => { state.refreshes++; version++; return lease(); },
  };
  return { state, auth };
}

describe('gateway forwarder', () => {
  it('maps the path, overwrites caller identity and filters response secrets', async () => {
    const { stub, table, close } = await withStub(() => ({
      status: 200, body: '{"ok":true}', headers: { 'set-cookie': 's=1', 'x-ok': 'yes' },
    }));
    try {
      const forward = createForwarder({ table, auth: stubInjector().auth });
      const res = await forward({
        method: 'POST', path: '/v1/chat',
        headers: { authorization: 'Bearer CLI', cookie: 'session=abc', 'content-type': 'application/json' },
        body: Buffer.from('{}'),
      });
      expect(res.status).toBe(200);
      expect(await readText(res.body)).toBe('{"ok":true}');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.headers['x-ok']).toBe('yes');
      expect(stub.hits).toHaveLength(1);
      expect(stub.hits[0]).toMatchObject({ path: '/v1/upstream', auth: 'Bearer tok-v0', cookie: undefined });
    } finally {
      await close();
    }
  });

  it('strips caller identity headers and lets the credential identity win', async () => {
    const { stub, table, close } = await withStub(() => ({ status: 200, body: '{}' }));
    try {
      const auth: AuthInjector = {
        acquire: async () => ({
          credentialVersion: 'v0',
          accountId: 'acc-credential',
          apply: (h: Record<string, string>) => {
            h.authorization = 'Bearer tok';
            h['chatgpt-account-id'] = 'acc-credential';
          },
        }),
        afterUnauthorized: async () => { throw new Error('no refresh'); },
      };
      const forward = createForwarder({ table, auth, stripHeaders: ['chatgpt-account-id'] });
      const res = await forward({
        method: 'POST', path: '/v1/chat',
        headers: { 'chatgpt-account-id': 'acc-caller' },
        body: Buffer.from('{}'),
      });
      expect(res.status).toBe(200);
      expect(stub.hits).toHaveLength(1);
      expect(stub.hits[0].account).toBe('acc-credential');
    } finally {
      await close();
    }
  });

  it('normalizes error bodies to fixed text and reports attempts', async () => {
    const { stub, table, close } = await withStub(() => ({
      status: 401, body: '{"error":"CANARY_UPSTREAM_BODY"}',
      headers: { 'x-api-key': 'CANARY_KEY' },
    }));
    try {
      const inj = stubInjector();
      const forward = createForwarder({ table, auth: inj.auth });
      const res = await forward({
        method: 'POST', path: '/v1/chat', headers: {},
        body: Buffer.from('{}'),
      });
      expect(res.status).toBe(401);
      expect(res.attempts).toBe(1);
      expect(await readText(res.body)).toBe('gateway error: upstream_auth_rejected');
      expect(res.headers['x-api-key']).toBeUndefined();
      expect(stub.hits).toHaveLength(1);
    } finally {
      await close();
    }
    const second = await withStub(() => ({ status: 500, body: 'CANARY_500_BODY' }));
    try {
      const forward = createForwarder({ table: second.table, auth: stubInjector().auth });
      const res = await forward({ method: 'POST', path: '/v1/chat', headers: {}, body: Buffer.from('{}') });
      expect(res.status).toBe(500);
      expect(await readText(res.body)).toBe('gateway error: upstream_error');
    } finally {
      await second.close();
    }
  });

  it('reports two attempts on replay and normalizes the second 401', async () => {
    const { stub, table, close } = await withStub(() => ({ status: 401, body: '{"error":"CANARY"}' }));
    try {
      const forward = createForwarder({ table, auth: stubInjector().auth });
      const res = await forward({
        method: 'POST', path: '/v1/chat', headers: {},
        body: Buffer.from('{}'),
        bodyFactory: () => Buffer.from('{}'),
      });
      expect(res.status).toBe(401);
      expect(res.attempts).toBe(2);
      expect(await readText(res.body)).toBe('gateway error: upstream_auth_rejected');
      expect(stub.hits).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it('rebuilds entity headers for normalized error bodies', async () => {
    const fixed = 'gateway error: upstream_auth_rejected';
    const { table, close } = await withStub(() => ({
      status: 401, body: '{"error":"CANARY"}',
      headers: { 'content-length': '18', 'content-encoding': 'gzip', 'content-type': 'application/json', 'x-ok': 'yes' },
    }));
    try {
      const forward = createForwarder({ table, auth: stubInjector().auth });
      const res = await forward({
        method: 'POST', path: '/v1/chat', headers: {},
        body: Buffer.from('{}'),
      });
      expect(res.status).toBe(401);
      expect(await readText(res.body)).toBe(fixed);
      expect(res.headers['content-length']).toBe(String(Buffer.byteLength(fixed)));
      expect(res.headers['content-type']).toBe('text/plain');
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['x-ok']).toBe('yes');
    } finally {
      await close();
    }
  });

  it('does not stall the replay on a never-ending first 401 body', async () => {
    let hits = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on('end', () => {
        hits++;
        if (hits === 1) {
          // 401 headers + partial body, never ended.
          res.writeHead(401, { 'content-type': 'application/json' });
          res.write('{"error":');
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('stub failed to bind');
    const table = compileRoutes(`http://127.0.0.1:${address.port}`, profile);
    try {
      const forward = createForwarder({ table, auth: stubInjector().auth });
      const res = await Promise.race([
        forward({
          method: 'POST', path: '/v1/chat', headers: {},
          body: Buffer.from('{}'),
          bodyFactory: () => Buffer.from('{}'),
        }),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('replay stalled')), 5000)),
      ]);
      expect(res.status).toBe(200);
      expect(hits).toBe(2);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('rejects unmatched routes without touching upstream', async () => {
    const { stub, table, close } = await withStub(() => ({ status: 200, body: '{}' }));
    try {
      const forward = createForwarder({ table, auth: stubInjector().auth });
      await expect(forward({ method: 'GET', path: '/v1/chat', headers: {} })).rejects.toMatchObject({ code: 'route_not_found' });
      await expect(forward({ method: 'POST', path: '/v1/other', headers: {} })).rejects.toMatchObject({ code: 'route_not_found' });
      await expect(forward({ method: 'POST', path: '/v1/chat?evil=1', headers: {} })).rejects.toMatchObject({ code: 'route_not_found' });
      expect(stub.hits).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it('replays once on 401 with a regenerated body, then returns the second response', async () => {
    const { stub, table, close } = await withStub((hit) => hit === 1
      ? { status: 401, body: '{"error":"expired"}' }
      : { status: 200, body: '{"ok":true}' });
    try {
      const inj = stubInjector();
      const forward = createForwarder({ table, auth: inj.auth });
      const res = await forward({
        method: 'POST', path: '/v1/chat', headers: {},
        body: Buffer.from('{"prompt":"hi"}'),
        bodyFactory: () => Buffer.from('{"prompt":"hi"}'),
      });
      expect(res.status).toBe(200);
      expect(stub.hits).toHaveLength(2);
      expect(stub.hits[0].auth).toBe('Bearer tok-v0');
      expect(stub.hits[1].auth).toBe('Bearer tok-v1');
      expect(inj.state).toMatchObject({ acquires: 1, refreshes: 1 });
    } finally {
      await close();
    }
  });

  it('returns the original 401 when the body cannot be regenerated, after refreshing for later calls', async () => {
    const { stub, table, close } = await withStub(() => ({ status: 401, body: '{"error":"expired"}' }));
    try {
      const inj = stubInjector();
      const forward = createForwarder({ table, auth: inj.auth });
      const res = await forward({
        method: 'POST', path: '/v1/chat', headers: {},
        body: Buffer.from('{"prompt":"hi"}'),
      });
      expect(res.status).toBe(401);
      expect(stub.hits).toHaveLength(1);
      expect(inj.state.refreshes).toBe(1);
    } finally {
      await close();
    }
  });

  it('does not replay on non-retry routes and never attempts a third time', async () => {
    const { stub, table, close } = await withStub(() => ({ status: 401, body: '{"error":"expired"}' }));
    try {
      const inj = stubInjector();
      const forward = createForwarder({ table, auth: inj.auth });
      const res = await forward({
        method: 'POST', path: '/v1/noretry', headers: {},
        body: Buffer.from('{}'),
        bodyFactory: () => Buffer.from('{}'),
      });
      expect(res.status).toBe(401);
      expect(stub.hits).toHaveLength(1);
      expect(inj.state.refreshes).toBe(1);
    } finally {
      await close();
    }
    const second = await withStub(() => ({ status: 401, body: '{}' }));
    try {
      const inj = stubInjector();
      const forward = createForwarder({ table: second.table, auth: inj.auth });
      const res = await forward({
        method: 'POST', path: '/v1/chat', headers: {},
        body: Buffer.from('{}'),
        bodyFactory: () => Buffer.from('{}'),
      });
      expect(res.status).toBe(401);
      expect(second.stub.hits).toHaveLength(2);
    } finally {
      await second.close();
    }
  });

  it('passes redirects through without following them', async () => {
    const { stub, table, close } = await withStub(() => ({
      status: 302, body: '', headers: { location: 'https://elsewhere.example/x' },
    }));
    try {
      const forward = createForwarder({ table, auth: stubInjector().auth });
      const res = await forward({ method: 'POST', path: '/v1/chat', headers: {}, body: Buffer.from('{}') });
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('https://elsewhere.example/x');
      expect(stub.hits).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('reports upstream failures as a fixed-code gateway error', async () => {
    const table = compileRoutes('http://127.0.0.1:9', profile);
    const forward = createForwarder({ table, auth: stubInjector().auth });
    await expect(forward({ method: 'POST', path: '/v1/chat', headers: {}, body: Buffer.from('{}') }))
      .rejects.toMatchObject({ code: 'upstream_error' });
    try {
      await forward({ method: 'POST', path: '/v1/chat', headers: {}, body: Buffer.from('{}') });
    } catch (err) {
      expect(err).toBeInstanceOf(GatewayError);
      expect((err as Error).message).toBe('gateway error: upstream_error');
    }
  });
});
