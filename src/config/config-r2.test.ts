import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './loader.js';
import { deliberate } from '../deliberation/protocol.js';
import { MockProvider } from '../providers/mock.js';
import { OpenAICompatibleProvider } from '../providers/api/openai-compatible.js';
import type { WitanConfig } from './types.js';

const config = (): WitanConfig => ({ version: 1, participants: { a: { transport: 'mock' } },
  roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' }, deliberation: { max_rounds: 1 } });
afterEach(() => vi.unstubAllGlobals());

describe('R15 validation precedes provider construction', () => {
  it.each([
    { version: 999 }, { version: '1' }, { participants: [] }, { participants: { a: null } },
    { participants: { a: { transport: 'unknown' } } }, { participants: { a: { transport: 'gemini-cli' } } },
    { participants: { a: { transport: 'mock', quota: [] } } }, { participants: { a: { transport: 'mock', quota: { rpm: NaN } } } },
    { participants: { a: { transport: 'mock', quota_group: [] } } }, { participants: { a: { transport: 'mock', api_key: 1 } } },
    { participants: { a: { transport: 'mock', receipt_source: 'bogus' } } },
    { roles: [] }, { roles: { deliberators: ['a', 'a'], decider: 'a', summarizer: 'a', verifier: 'a' } },
    { roles: { deliberators: ['a'], decider: null, summarizer: 'a', verifier: 'a' } },
    { deliberation: [] }, { deliberation: { max_rounds: 0 } }, { deliberation: { max_rounds: 1.9 } },
    { deliberation: { max_rounds: null } }, { deliberation: { max_rounds: Infinity } },
  ])('rejects invalid public input %j before constructing providers', async (delta) => {
    const createProvider = vi.fn();
    await expect(deliberate('q', { ...config(), ...delta } as WitanConfig, { createProvider })).rejects.toThrow();
    expect(createProvider).not.toHaveBeenCalled();
  });

  it.each(['', 'null', '[]', '42', '{}'])('rejects an empty or non-mapping document: %s', (text) => {
    const directory = mkdtempSync(join(tmpdir(), 'witan-config-r2-'));
    try {
      const file = join(directory, 'config.yaml'); writeFileSync(file, text);
      expect(() => loadConfig(file)).toThrow(/document/);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

describe('S7 codex-cli restricted_read fails closed', () => {
  const rr = { proxy_url: 'http://127.0.0.1:9' };
  it('rejects codex-cli + restricted_read before constructing providers', async () => {
    const createProvider = vi.fn();
    await expect(deliberate('q', { ...config(), participants: { a: { transport: 'codex-cli', restricted_read: rr } } } as WitanConfig, { createProvider })).rejects.toThrow(/codex-cli.*restricted_read|restricted_read.*codex-cli/);
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('still admits claude-code + restricted_read', async () => {
    // Boundary: this proves loader validation does not mis-reject claude-code.
    // It uses a MockProvider, so it is NOT evidence for real claude-code
    // restricted-read admission (that evidence lives in the C4 probes).
    const createProvider = vi.fn(() => new MockProvider('a'));
    await deliberate('q', { ...config(), participants: { a: { transport: 'claude-code', restricted_read: rr } } } as WitanConfig, { createProvider });
    expect(createProvider).toHaveBeenCalled();
  });

  it.each([
    { transport: 'openai-compatible', extra: { base_url: 'http://127.0.0.1:9' } },
    { transport: 'gemini-api', extra: {} },
    { transport: 'gateway', extra: {} },
  ])('still warns-and-ignores restricted_read on $transport', async ({ transport, extra }) => {
    // Boundary: this proves validation passes AND the warn-and-ignore
    // branch runs (the warning text is asserted, not just provider
    // construction). Factory ignore for these transports is structural:
    // the factory never reads restricted_read for them (grep-able).
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const createProvider = vi.fn(() => new MockProvider('a'));
      await deliberate('q', { ...config(), participants: { a: { transport, ...extra, restricted_read: rr } } } as WitanConfig, { createProvider });
      expect(createProvider).toHaveBeenCalled();
      expect(err).toHaveBeenCalledWith(expect.stringContaining('restricted_read only takes effect for the claude-code transport'));
    } finally {
      err.mockRestore();
    }
  });
});

describe('R18 discovery permissions are not chat permissions', () => {
  it.each([403, 404, 405])('continues to real chat when /models returns %s', async (status) => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/models')
      ? new Response(JSON.stringify({ error: { message: 'model enumeration forbidden' } }), { status, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ choices: [{ message: { content: 'chat works' } }] }), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetcher);
    const provider = new OpenAICompatibleProvider({ name: 'a', apiKey: 'controlled', model: 'm', baseURL: 'https://controlled.invalid/v1' });
    expect(await provider.checkAvailability()).toMatchObject({ available: true, detail: expect.stringContaining('chat capability unverified') });
    expect(await provider.chat([{ role: 'user', content: 'q' }])).toBe('chat works');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('treats SDK status 401 as invalid credentials, independent of body digits', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'bad key 403 404' } }),
      { status: 401, headers: { 'content-type': 'application/json' } })));
    const provider = new OpenAICompatibleProvider({ name: 'a', apiKey: 'controlled', model: 'm' });
    expect(await provider.checkAvailability()).toMatchObject({ available: false, reason: 'no_auth' });
  });
});
