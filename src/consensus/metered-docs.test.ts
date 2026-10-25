/**
 * Slice 1 engine integration (v2): meteredCall forwards docs to the
 * provider call as restrictedRead, and passes no restrictedRead without them.
 */
import { describe, expect, it } from 'vitest';
import { AuditLedger } from './audit.js';
import { CallBudget, TokenBudget, meteredCall, type CallClass, type MeteringCtx } from './metering.js';
import type { AIProvider, ChatMessage, ProviderCallOptions, ProviderStatus } from '../providers/types.js';

class RecordingProvider implements AIProvider {
  readonly name = 'p1';
  readonly transport = 'mock';
  readonly model = 'mock';
  readonly toolPolicy = 'disabled' as const;
  readonly chats: { options?: ProviderCallOptions }[] = [];
  async chat(_messages: ChatMessage[], _systemPrompt?: string, options?: ProviderCallOptions): Promise<string> {
    this.chats.push({ options });
    return 'mock reply';
  }
  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
  async dispose(): Promise<void> {}
}

const ctx = (): MeteringCtx => ({
  calls: new CallBudget({ phase1: 5 } as Record<CallClass, number>),
  tokens: new TokenBudget(1_000_000),
  usage: [],
  audit: new AuditLedger(),
  parseErrors: [],
});

describe('meteredCall docs forwarding', () => {
  it('passes docs as restrictedRead', async () => {
    const provider = new RecordingProvider();
    const text = await meteredCall(ctx(), 'phase1', 'p1', provider, 'hello', 'phase1:p1', {
      docs: [{ name: 'brief.md', content: 'DOC' }],
    });
    expect(text).toBe('mock reply');
    expect(provider.chats[0].options?.restrictedRead?.docs).toEqual([{ name: 'brief.md', content: 'DOC' }]);
  });

  it('passes no restrictedRead without docs', async () => {
    const provider = new RecordingProvider();
    await meteredCall(ctx(), 'phase1', 'p1', provider, 'hello', 'phase1:p1');
    expect(provider.chats[0].options?.restrictedRead).toBeUndefined();
  });
});
