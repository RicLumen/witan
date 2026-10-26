/**
 * S1 receipt plumbing: callWithReceipt prefers a provider's own
 * chatWithReceipt and otherwise synthesizes an honest unknown-basis
 * receipt from a single chat() call — never a second attempt, never
 * fabricated reported values.
 */
import { describe, expect, it } from 'vitest';
import { callWithReceipt, type AIProvider, type ChatMessage, type ProviderCallOptions, type ProviderReply, type ProviderStatus } from './types.js';

class PlainProvider implements AIProvider {
  readonly name = 'plain';
  readonly transport = 'mock';
  readonly model = 'plain-model';
  readonly toolPolicy = 'disabled' as const;
  chats = 0;
  async chat(): Promise<string> {
    this.chats += 1;
    return 'plain reply';
  }
  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
}

class ReceiptProvider implements AIProvider {
  readonly name = 'receipted';
  readonly transport = 'mock';
  readonly model = 'req-model';
  readonly toolPolicy = 'disabled' as const;
  chats = 0;
  async chat(): Promise<string> {
    this.chats += 1;
    return 'via chat';
  }
  async chatWithReceipt(): Promise<ProviderReply> {
    this.chats += 1;
    return {
      text: 'via receipt',
      receipt: {
        requestedModel: 'req-model',
        reportedModel: 'served-model',
        usage: { input: 11, output: 7, basis: 'reported' },
        responseId: 'resp-1',
        source: 'direct',
      },
    };
  }
  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
}

const msgs: ChatMessage[] = [{ role: 'user', content: 'hi' }];

describe('callWithReceipt', () => {
  it('synthesizes an unknown receipt for providers without chatWithReceipt', async () => {
    const provider = new PlainProvider();
    const reply = await callWithReceipt(provider, msgs);
    expect(reply.text).toBe('plain reply');
    expect(provider.chats).toBe(1);
    expect(reply.receipt.requestedModel).toBe('plain-model');
    expect(reply.receipt.reportedModel).toBeNull();
    expect(reply.receipt.usage).toEqual({ basis: 'unknown' });
    expect(reply.receipt.source).toBe('unknown');
    expect(reply.receipt.responseId).toBeUndefined();
  });

  it('prefers chatWithReceipt and issues exactly one attempt', async () => {
    const provider = new ReceiptProvider();
    const reply = await callWithReceipt(provider, msgs);
    expect(reply.text).toBe('via receipt');
    expect(provider.chats).toBe(1);
    expect(reply.receipt.reportedModel).toBe('served-model');
    expect(reply.receipt.usage.basis).toBe('reported');
  });

  it('propagates provider failures without synthesizing a receipt', async () => {
    const failing: AIProvider = {
      name: 'f',
      transport: 'mock',
      model: 'm',
      async chat(): Promise<string> {
        throw new Error('boom');
      },
      async checkAvailability(): Promise<ProviderStatus> {
        return { available: true, detail: 'mock' };
      },
    };
    await expect(callWithReceipt(failing, msgs)).rejects.toThrow('boom');
  });

  it('passes options through to chatWithReceipt', async () => {
    const seen: ProviderCallOptions[] = [];
    const provider: AIProvider = {
      name: 'o',
      transport: 'mock',
      model: 'm',
      async chat(): Promise<string> {
        return 'x';
      },
      async chatWithReceipt(_m: ChatMessage[], _s?: string, o?: ProviderCallOptions): Promise<ProviderReply> {
        seen.push(o ?? {});
        return { text: 'x', receipt: { requestedModel: 'm', reportedModel: null, usage: { basis: 'unknown' }, source: 'unknown' } };
      },
      async checkAvailability(): Promise<ProviderStatus> {
        return { available: true, detail: 'mock' };
      },
    };
    await callWithReceipt(provider, msgs, 'sys', { signal: undefined });
    expect(seen).toHaveLength(1);
  });
});
