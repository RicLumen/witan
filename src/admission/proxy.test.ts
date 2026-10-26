import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { isEndpointAllowed, startAuthProxy } from './proxy.js';

describe('isEndpointAllowed', () => {
  const DEFAULT = [{ method: 'POST', path: '/v1/messages' }];
  it('authorizes method + exact path, not prefixes or other methods', () => {
    expect(isEndpointAllowed('POST', '/v1/messages', DEFAULT)).toBe(true);
    expect(isEndpointAllowed('POST', '/v1/messages?x=1', DEFAULT)).toBe(true);
    expect(isEndpointAllowed('GET', '/v1/messages', DEFAULT)).toBe(false);
    expect(isEndpointAllowed('POST', '/v1/other', DEFAULT)).toBe(false);
    expect(isEndpointAllowed('POST', '/v1/messages/extra', DEFAULT)).toBe(false);
    expect(isEndpointAllowed('POST', '/v1evil', DEFAULT)).toBe(false);
    expect(isEndpointAllowed(undefined, '/v1/messages', DEFAULT)).toBe(false);
  });
});

describe('startAuthProxy', () => {
  it('injects auth, enforces the path allowlist, and passes responses through', async () => {
    let hits = 0;
    let seenAuth: string | undefined;
    let seenApiKey: string | string[] | undefined;
    let seenPath: string | undefined;
    const target = createServer((req, res) => {
      hits += 1;
      seenAuth = req.headers.authorization;
      seenApiKey = req.headers['x-api-key'];
      seenPath = req.url;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === 'string') throw new Error('target failed to bind');
    const proxy = await startAuthProxy({ targetBaseUrl: `http://127.0.0.1:${targetAddress.port}`, apiKey: 'SECRET-KEY' });
    try {
      const ok = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer CLI-KEY', 'x-api-key': 'CLI-KEY' }, body: JSON.stringify({ hello: 'world' }) });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true });
      expect(hits).toBe(1);
      expect(seenAuth).toBe('Bearer SECRET-KEY');
      expect(seenApiKey).toBe('SECRET-KEY');
      expect(seenPath).toBe('/v1/messages');
      const denied = await fetch(`${proxy.url}/admin/reset`, { method: 'POST' });
      expect(denied.status).toBe(404);
      expect(hits).toBe(1);
      // P1-6: same path with the wrong method, and a sibling endpoint
      // with the right method, are both rejected without reaching the target.
      const wrongMethod = await fetch(`${proxy.url}/v1/messages`, { method: 'GET' });
      expect(wrongMethod.status).toBe(404);
      const sibling = await fetch(`${proxy.url}/v1/other`, { method: 'POST' });
      expect(sibling.status).toBe(404);
      expect(hits).toBe(1);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve, reject) => target.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('does not forward the downstream Host header to the target', async () => {
    let seenHost: string | undefined;
    const target = createServer((req, res) => {
      seenHost = req.headers.host;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === 'string') throw new Error('target failed to bind');
    const proxy = await startAuthProxy({ targetBaseUrl: `http://127.0.0.1:${targetAddress.port}`, apiKey: 'SECRET-KEY' });
    try {
      // The downstream client talks to the proxy's loopback address, so its
      // Host header names the proxy, not the target. Forwarding it makes
      // Host-validating backends reject the request (TLS alert or 403).
      const res = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(200);
      expect(seenHost).toBe(`127.0.0.1:${targetAddress.port}`);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve, reject) => target.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('strips Connection-named and proxy-auth headers in both directions', async () => {
    // Raw node:http is used because fetch forbids setting Connection.
    const { request: httpRequest } = await import('node:http');
    let seenHop: string | string[] | undefined;
    let seenProxyAuth: string | string[] | undefined;
    const target = createServer((req, res) => {
      seenHop = req.headers['x-hop'];
      seenProxyAuth = req.headers['proxy-authorization'];
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-ok': 'yes',
        connection: 'X-Resp-Hop',
        'x-resp-hop': 'secret',
        'proxy-authenticate': 'Basic realm="x"',
      });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === 'string') throw new Error('target failed to bind');
    const proxy = await startAuthProxy({ targetBaseUrl: `http://127.0.0.1:${targetAddress.port}`, apiKey: 'SECRET-KEY' });
    try {
      const proxyUrl = new URL(proxy.url);
      const { status, headers } = await new Promise<{ status: number | undefined; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
        const req = httpRequest({
          hostname: proxyUrl.hostname,
          port: Number(proxyUrl.port),
          path: '/v1/messages',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            connection: 'X-Hop',
            'x-hop': 'secret',
            'proxy-authorization': 'Basic Og==',
          },
        }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
        });
        req.on('error', reject);
        req.end('{}');
      });
      expect(status).toBe(200);
      expect(seenHop).toBeUndefined();
      expect(seenProxyAuth).toBeUndefined();
      expect(headers['x-ok']).toBe('yes');
      expect(headers['x-resp-hop']).toBeUndefined();
      expect(headers['proxy-authenticate']).toBeUndefined();
    } finally {
      await proxy.close();
      await new Promise<void>((resolve, reject) => target.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
