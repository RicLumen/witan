/**
 * S1 tuning wrapper: wrapping must not drop admission capability or
 * receipts. restrictedReadBinding delegates to the inner provider, and
 * calls capture the inner receipt when one exists.
 */
import { describe, expect, it } from 'vitest';
import type { AIProvider, ProviderReply, ProviderStatus } from '../providers/types.js';
import { meteredProvider, type MeteredCall } from './metering.js';

class InnerWithReceipt implements AIProvider {
  readonly name = 'inner';
  readonly transport = 'mock';
  readonly model = 'm';
  readonly toolPolicy = 'disabled' as const;
  async chat(): Promise<string> {
    return 'inner reply';
  }
  async chatWithReceipt(): Promise<ProviderReply> {
    return {
      text: 'inner reply',
      receipt: {
        requestedModel: 'm',
        reportedModel: 'served',
        usage: { input: 4, output: 2, basis: 'reported' },
        source: 'direct',
      },
    };
  }
  restrictedReadBinding(): { implementation: string; configHash: string } {
    return { implementation: 'impl-1', configHash: 'hash-1' };
  }
  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
}

describe('meteredProvider receipt + binding delegation', () => {
  it('delegates restrictedReadBinding to the inner provider', () => {
    const calls: MeteredCall[] = [];
    const wrapped = meteredProvider(new InnerWithReceipt(), calls);
    expect(wrapped.restrictedReadBinding?.()).toEqual({ implementation: 'impl-1', configHash: 'hash-1' });
  });

  it('captures the inner receipt on chat() and on chatWithReceipt()', async () => {
    const calls: MeteredCall[] = [];
    const wrapped = meteredProvider(new InnerWithReceipt(), calls);
    await wrapped.chat([{ role: 'user', content: 'q' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].ok).toBe(true);
    expect(calls[0].receipt?.reportedModel).toBe('served');
    expect(calls[0].receipt?.usage.basis).toBe('reported');

    const calls2: MeteredCall[] = [];
    const wrapped2 = meteredProvider(new InnerWithReceipt(), calls2);
    const reply = await wrapped2.chatWithReceipt!([{ role: 'user', content: 'q' }]);
    expect(reply.text).toBe('inner reply');
    expect(calls2[0].receipt?.reportedModel).toBe('served');
  });

  it('leaves receipt undefined when the inner provider has none', async () => {
    const calls: MeteredCall[] = [];
    const plain: AIProvider = {
      name: 'plain',
      transport: 'mock',
      model: 'm',
      async chat(): Promise<string> {
        return 'plain';
      },
      async checkAvailability(): Promise<ProviderStatus> {
        return { available: true, detail: 'mock' };
      },
    };
    const wrapped = meteredProvider(plain, calls);
    await wrapped.chat([{ role: 'user', content: 'q' }]);
    expect(calls[0].receipt).toBeUndefined();
    expect(wrapped.chatWithReceipt).toBeUndefined();
    expect(wrapped.restrictedReadBinding).toBeUndefined();
  });

  it('records failed calls without a receipt', async () => {
    const calls: MeteredCall[] = [];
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
    const wrapped = meteredProvider(failing, calls);
    await expect(wrapped.chat([{ role: 'user', content: 'q' }])).rejects.toThrow('boom');
    expect(calls).toHaveLength(1);
    expect(calls[0].ok).toBe(false);
    expect(calls[0].receipt).toBeUndefined();
  });
});
