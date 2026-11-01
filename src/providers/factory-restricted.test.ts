/**
 * Config-file restricted_read wiring (slice 1): loader validation, factory
 * pass-through to ClaudeCodeProvider, and the wrong-transport warning.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProvider } from './factory.js';
import { ClaudeCodeProvider } from './cli/claude-code.js';
import { deliberate } from '../deliberation/protocol.js';
import type { GatewayContext } from '../gateway/context.js';
import type { WitanConfig } from '../config/types.js';

const config = (): WitanConfig => ({ version: 1, participants: { a: { transport: 'mock' } },
  roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' }, deliberation: { max_rounds: 1 } });
afterEach(() => vi.unstubAllGlobals());

describe('restricted_read factory wiring', () => {
  it('enables sandboxing on claude-code from the connection endpoint (UAA-L18)', () => {
    const ctx = {
      connections: {
        proxy: {
          endpoint: 'http://127.0.0.1:9',
          wire_protocol: 'anthropic',
          route_profile: 'anthropic-messages-v1',
          visibility: 'gateway' as const,
          capability: { generation: 'none' as const, tools: 'none' as const },
          proxy_env_var: 'ANTHROPIC_BASE_URL',
        },
      },
      auth: {},
    } as unknown as GatewayContext;
    const provider = createProvider('c', {
      transport: 'claude-code',
      connection: 'proxy',
      restricted_read: { cover_dirs: ['/x'] },
    }, undefined, ctx);
    expect(provider).toBeInstanceOf(ClaudeCodeProvider);
    expect((provider as ClaudeCodeProvider).restrictedRead).toBe(true);
  });

  it('fails closed when restricted_read has no connection', () => {
    expect(() => createProvider('c', {
      transport: 'claude-code',
      restricted_read: { cover_dirs: ['/x'] },
    })).toThrow(/connection whose endpoint is the auth proxy/);
  });

  it('leaves claude-code in direct mode without the field', () => {
    const provider = createProvider('c', { transport: 'claude-code' });
    expect((provider as ClaudeCodeProvider).restrictedRead).toBe(false);
  });
});

describe('restricted_read loader validation', () => {
  it.each([
    { participants: { a: { transport: 'mock', restricted_read: [] } } },
    { participants: { a: { transport: 'claude-code', restricted_read: {} } } },
    { participants: { a: { transport: 'mock', restricted_read: { proxy_url: '' } } } },
    { participants: { a: { transport: 'mock', restricted_read: { proxy_url: 'http://127.0.0.1:9', cover_dirs: [''] } } } },
    { participants: { a: { transport: 'mock', restricted_read: { proxy_url: 'http://127.0.0.1:9', home_dir: 1 } } } },
  ])('rejects invalid restricted_read %j before constructing providers', async (delta) => {
    const createProviderFn = vi.fn();
    await expect(deliberate('q', { ...config(), ...delta } as WitanConfig, { createProvider: createProviderFn })).rejects.toThrow(/restricted_read/);
    expect(createProviderFn).not.toHaveBeenCalled();
  });

  it('warns but proceeds when set on a non-claude-code transport', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await deliberate('q', {
        ...config(),
        participants: { a: { transport: 'mock', restricted_read: { proxy_url: 'http://127.0.0.1:9' } } },
      } as WitanConfig);
      expect(result).toBeDefined();
      expect(err).toHaveBeenCalledWith(expect.stringContaining('restricted_read'));
    } finally {
      err.mockRestore();
    }
  });
});
