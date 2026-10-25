import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { isPathAllowed, startAuthProxy } from './proxy.js';

describe('isPathAllowed', () => {
  it('matches exact segments, not string prefixes', () => {
    expect(isPathAllowed('/v1/messages', ['/v1/'])).toBe(true);
    expect(isPathAllowed('/v1/messages?x=1', ['/v1/'])).toBe(true);
    expect(isPathAllowed('/v1evil', ['/v1'])).toBe(false);
    expect(isPathAllowed('/v1/messages', ['/v1'])).toBe(true);
    expect(isPathAllowed('/v2/messages', ['/v1/'])).toBe(false);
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
    } finally {
      await proxy.close();
      await new Promise<void>((resolve, reject) => target.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
