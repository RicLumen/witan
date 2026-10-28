import { describe, expect, it } from 'vitest';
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
      queryKeys: ['q'],
      retryOnAuth401: true,
    },
  ],
};

describe('gateway routes', () => {
  it('matches exact method and path, rebuilding only allowlisted query keys', () => {
    const table = compileRoutes('http://127.0.0.1:9', profile);
    expect(table.match('POST', '/v1/chat')).toMatchObject({ upstreamPath: '/v1/upstream' });
    expect(table.match('POST', '/v1/chat?q=1&q=2')).toMatchObject({ upstreamPath: '/v1/upstream?q=1&q=2' });
    expect(table.match('GET', '/v1/chat')).toBeNull();
    expect(table.match('POST', '/v1/chat/extra')).toBeNull();
    expect(table.match('POST', '/v1/chat?other=1')).toBeNull();
    expect(table.match('POST', '/v1/chat?evil=1&q=1')).toBeNull();
  });

  it('rejects malformed paths', () => {
    const table = compileRoutes('http://127.0.0.1:9', profile);
    expect(table.isPathValid('/v1/chat')).toBe(true);
    expect(table.isPathValid('https://evil/x')).toBe(false);
    expect(table.isPathValid('//evil/x')).toBe(false);
    expect(table.isPathValid('/v1/../x')).toBe(false);
    expect(table.isPathValid('/v1%2fchat')).toBe(false);
    expect(table.isPathValid('/v1%5cchat')).toBe(false);
    expect(table.isPathValid('/v1%00chat')).toBe(false);
    expect(table.isPathValid('/v1%zzchat')).toBe(false);
    expect(table.match('POST', '/v1%2fchat')).toBeNull();
  });

  it('rejects path-ful targets and duplicate routes at compile time', () => {
    expect(() => compileRoutes('http://127.0.0.1:9/v1', profile)).toThrow(/origin-only/);
    const dup: RouteProfile = {
      ...profile,
      routes: [...profile.routes, { ...profile.routes[0], id: 'chat-2' }],
    };
    expect(() => compileRoutes('http://127.0.0.1:9', dup)).toThrow(/duplicate incoming route/);
  });

  it('legacy null queryKeys passes the query through unchanged', () => {
    const legacy: RouteProfile = {
      ...profile,
      routes: [{ ...profile.routes[0], queryKeys: null }],
    };
    const table = compileRoutes('http://127.0.0.1:9', legacy);
    expect(table.match('POST', '/v1/chat?anything=1&x=2')).toMatchObject({ upstreamPath: '/v1/upstream?anything=1&x=2' });
  });
});
