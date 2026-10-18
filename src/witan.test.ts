import { describe, it, expect } from 'vitest';
import { deliberate } from './deliberation/protocol.js';
import { MockProvider } from './providers/mock.js';
import { createProvider, resolveParticipants } from './providers/factory.js';
import type { WitanConfig } from './config/types.js';
import { extractJsonBlock, normalizeActionItems } from './deliberation/output.js';
import { validateConfig } from './config/loader.js';

// Patch factory to inject mocks: we test protocol logic with a stubbed resolver.
// Instead, build config with mock transport and stub createProvider via module state.
import * as factory from './providers/factory.js';

function testConfig(): WitanConfig {
  return {
    version: 1,
    participants: {
      'alice': { transport: 'mock' },
      'bob': { transport: 'mock' },
      'carol': { transport: 'mock' },
    },
    roles: {
      deliberators: ['alice', 'bob'],
      decider: 'carol',
      summarizer: 'carol',
      verifier: 'alice',
    },
    deliberation: { max_rounds: 2 },
  };
}

describe('deliberation protocol', () => {
  it('runs blind round then cross-exam, excludes nobody when all available', async () => {
    const config = testConfig();
    validateConfig(config);
    const result = await deliberate('Is the sky blue?', config);
    expect(result.rounds).toHaveLength(2);
    expect(result.rounds[0].blind).toBe(true);
    expect(result.rounds[1].blind).toBe(false);
    expect(result.participants).toEqual(['alice', 'bob']);
    expect(result.degraded).toHaveLength(0);
    expect(result.decision.decider).toBe('carol');
    expect(result.actionItems).toBeDefined();
  });

  it('degrades gracefully when a deliberator is unavailable', async () => {
    const config = testConfig();
    const flakyBob = (id: string, cfg: any) => {
      const p = factory.createProvider(id, cfg);
      if (id === 'bob') {
        p.checkAvailability = async () => ({ available: false, reason: 'no_auth', detail: 'test' });
      }
      return p;
    };
    const result = await deliberate('Test topic', config, { createProvider: flakyBob });
    expect(result.participants).toEqual(['alice']);
    expect(result.degraded.map((d) => d.id)).toContain('bob');
  });

  it('throws a clear error when no deliberators are available', async () => {
    const config = testConfig();
    const noneAvailable = (id: string, cfg: any) => {
      const p = factory.createProvider(id, cfg);
      p.checkAvailability = async () => ({ available: false, reason: 'no_auth' });
      return p;
    };
    await expect(deliberate('Test', config, { createProvider: noneAvailable }))
      .rejects.toThrow(/No deliberators available/);
  });
});

describe('output parsing', () => {
  it('extracts action items from a json fenced block', () => {
    const text = 'summary\n```json\n[{"title":"Do X","detail":"details","owner":"executor","verification":"check"}]\n```\ndone';
    const raw = extractJsonBlock(text);
    const items = normalizeActionItems(raw);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Do X');
    expect(items[0].id).toBe('action-1');
  });

  it('returns empty array when no json block', () => {
    expect(normalizeActionItems(extractJsonBlock('no json here'))).toEqual([]);
  });
});

describe('factory', () => {
  it('creates mock providers', () => {
    const p = createProvider('m1', { transport: 'mock' });
    expect(p).toBeInstanceOf(MockProvider);
    expect(p.name).toBe('m1');
  });

  it('resolves availability for all participants', async () => {
    const config = testConfig();
    const resolved = await resolveParticipants(['alice', 'bob'], config.participants);
    expect(resolved).toHaveLength(2);
    expect(resolved.every((r) => r.status.available)).toBe(true);
  });
});
