/**
 * Slice 1 engine integration (v1): the restrictedReadDocs supplier's docs
 * reach exactly the phases it names, and no other call carries options.
 */
import { describe, expect, it } from 'vitest';
import { deliberate } from './protocol.js';
import type { AIProvider, ChatMessage, ProviderCallOptions, ProviderStatus } from '../providers/types.js';
import type { WitanConfig } from '../config/types.js';

class RecordingProvider implements AIProvider {
  readonly name = 'a';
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

const config = (): WitanConfig => ({ version: 1, participants: { a: { transport: 'mock' } },
  roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' }, deliberation: { max_rounds: 1 } });

describe('v1 restrictedReadDocs supplier', () => {
  it('passes docs only to the phases the supplier names', async () => {
    const stub = new RecordingProvider();
    const result = await deliberate('q', config(), {
      createProvider: () => stub,
      restrictedReadDocs: (_id, phase) => (phase === 'summarize' || phase === 'decide')
        ? [{ name: 'brief.md', content: 'DOC' }]
        : undefined,
    });
    expect(result).toBeDefined();
    // Order: deliberator round, summarize, verify, decide.
    expect(stub.chats).toHaveLength(4);
    // No supplier → no docs passed (the capture callback alone does not
    // change prompts; direct providers ignore options entirely).
    expect(stub.chats[0].options?.restrictedRead?.docs).toEqual([]);
    expect(stub.chats[1].options?.restrictedRead?.docs).toEqual([{ name: 'brief.md', content: 'DOC' }]);
    expect(stub.chats[2].options?.restrictedRead?.docs).toEqual([]);
    expect(stub.chats[3].options?.restrictedRead?.docs).toEqual([{ name: 'brief.md', content: 'DOC' }]);
  });

  it('passes no options without a supplier (prompts unchanged)', async () => {
    const stub = new RecordingProvider();
    await deliberate('q', config(), { createProvider: () => stub });
    expect(stub.chats).toHaveLength(4);
    // No supplier → no docs passed (the capture callback alone does not
    // change prompts; direct providers ignore options entirely).
    expect(stub.chats.every((c) => (c.options?.restrictedRead?.docs ?? []).length === 0)).toBe(true);
  });
});
