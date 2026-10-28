import { createServer, request as httpRequest } from 'node:http';
import { describe, expect, it } from 'vitest';
import { AuthError } from '../auth/errors.js';
import type { AuthLease } from '../auth/token-manager.js';
import { startGatewayProxy } from './proxy.js';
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
      retryOnAuth401: false,
    },
  ],
};

const staticAuth = {
  acquire: async (): Promise<AuthLease> => ({
    credentialVersion: 'v0',
    apply: (h: Record<string, string>) => { h.authorization = 'Bearer STATIC'; },
  }),
  afterUnauthorized: async (): Promise<AuthLease> => {
    throw new Error('no refresh in this test');
  },
};

describe('gateway HTTP entry', () => {
  it('forwards, rejects disallowed paths, and returns fixed error text upstream-down', async () => {
    const target = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const address = target.address();
    if (!address || typeof address === 'string') throw new Error('target failed to bind');
    const table = compileRoutes(`http://127.0.0.1:${address.port}`, profile);
    const proxy = await startGatewayProxy({ table, auth: staticAuth });
    try {
      const ok = await fetch(`${proxy.url}/v1/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true });
      const denied = await fetch(`${proxy.url}/v1/other`, { method: 'POST' });
      expect(denied.status).toBe(404);
      expect(await denied.text()).toBe('gateway error: route_not_found');
    } finally {
      await proxy.close();
      await new Promise<void>((resolve, reject) => target.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('never sends the business request after the caller disconnects during auth', async () => {
    let hits = 0;
    const target = createServer((req, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const address = target.address();
    if (!address || typeof address === 'string') throw new Error('target failed to bind');
    const table = compileRoutes(`http://127.0.0.1:${address.port}`, profile);
    let releaseAuth!: () => void;
    const authBlocked = new Promise<void>((r) => { releaseAuth = r; });
    const blockingAuth = {
      acquire: (signal: AbortSignal): Promise<AuthLease> => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new AuthError('REQUEST_CANCELLED', 'caller gone')), { once: true });
        authBlocked.then(() => resolve({
          credentialVersion: 'v0',
          apply: (h: Record<string, string>) => { h.authorization = 'Bearer STATIC'; },
        }));
      }),
      afterUnauthorized: async (): Promise<AuthLease> => { throw new Error('no refresh'); },
    };
    const proxy = await startGatewayProxy({ table, auth: blockingAuth });
    try {
      const url = new URL(`${proxy.url}/v1/chat`);
      const clientReq = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST' }, () => {});
      clientReq.on('error', () => {});
      clientReq.write('{}');
      // Let the proxy reach the blocked auth wait, then disconnect.
      await new Promise((r) => setTimeout(r, 100));
      clientReq.destroy();
      // Let the socket close propagate so the abort is OBSERVED before
      // auth is released (the reviewer's probe order: close, then release).
      await new Promise((r) => setTimeout(r, 100));
      releaseAuth();
      await new Promise((r) => setTimeout(r, 200));
      expect(hits).toBe(0);
    } finally {
      releaseAuth();
      await proxy.close();
      await new Promise<void>((resolve, reject) => target.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('still forwards normally when the caller stays connected', async () => {
    // (covered by the first test; kept as a guard against over-eager aborts)
    const target = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const address = target.address();
    if (!address || typeof address === 'string') throw new Error('target failed to bind');
    const table = compileRoutes(`http://127.0.0.1:${address.port}`, profile);
    const proxy = await startGatewayProxy({ table, auth: staticAuth });
    try {
      const res = await fetch(`${proxy.url}/v1/chat`, { method: 'POST', body: '{}' });
      expect(res.status).toBe(200);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve, reject) => target.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('upstream-down path (existing behavior)', async () => {
    // Upstream gone: fixed text, no system error strings leaked.
    const deadTable = compileRoutes('http://127.0.0.1:9', profile);
    const dead = await startGatewayProxy({ table: deadTable, auth: staticAuth });
    try {
      const res = await fetch(`${dead.url}/v1/chat`, { method: 'POST', body: '{}' });
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).toBe('gateway error: upstream_error');
      expect(text).not.toContain('ECONNREFUSED');
    } finally {
      await dead.close();
    }
  });
});
