import { describe, expect, it } from 'vitest';
import { connectionTokens, filterRequestHeaders, filterResponseHeaders } from './headers.js';

describe('gateway headers', () => {
  it('request filter drops identity, hop and connection-named headers', () => {
    const out = filterRequestHeaders({
      'content-type': 'application/json',
      authorization: 'Bearer CLI',
      'x-api-key': 'CLI',
      cookie: 'session=abc',
      host: 'proxy:1234',
      'proxy-authorization': 'Basic Og==',
      connection: 'X-Hop',
      'x-hop': 'secret',
      'x-account-id': 'acc-1',
    }, ['x-account-id']);
    expect(out).toEqual({ 'content-type': 'application/json' });
  });

  it('response filter drops secret-adjacent and hop headers', () => {
    const out = filterResponseHeaders({
      'content-type': 'application/json',
      'x-ok': 'yes',
      'set-cookie': 'session=abc',
      authorization: 'Bearer upstream',
      'x-api-key': 'CANARY_KEY',
      connection: 'X-Resp-Hop',
      'x-resp-hop': 'secret',
      'proxy-authenticate': 'Basic realm="x"',
      'chatgpt-account-id': 'acc-1',
    }, ['chatgpt-account-id']);
    expect(out).toEqual({ 'content-type': 'application/json', 'x-ok': 'yes' });
  });

  it('connectionTokens splits and lowercases', () => {
    expect(connectionTokens('X-Hop, Keep-Alive')).toEqual(['x-hop', 'keep-alive']);
    expect(connectionTokens(['A', 'B, C'])).toEqual(['a', 'b', 'c']);
    expect(connectionTokens(undefined)).toEqual([]);
  });
});
