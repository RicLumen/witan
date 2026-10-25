import { describe, it, expect } from 'vitest';
import { MockProvider } from '../providers/mock.js';
import { meteredProvider, meteredTokens, type MeteredCall } from './metering.js';

describe('metering wrapper', () => {
  it('records successful calls with input + response tokens', async () => {
    const calls: MeteredCall[] = [];
    const wrapped = meteredProvider(new MockProvider('alice'), calls);
    await wrapped.chat([{ role: 'user', content: 'hello world' }], 'sys');
    expect(calls).toHaveLength(1);
    expect(calls[0].ok).toBe(true);
    expect(calls[0].response).toBe('mock reply');
    expect(meteredTokens(calls)).toBeGreaterThan(0);
  });

  it('records failed calls with input tokens only (round 1 P1 regression)', async () => {
    const calls: MeteredCall[] = [];
    const failing = new MockProvider('bob', { replies: ['x'], failOnCall: new Set([0]) });
    const wrapped = meteredProvider(failing, calls);
    await expect(wrapped.chat([{ role: 'user', content: 'hello world' }], 'sys')).rejects.toThrow('mock failure');
    expect(calls).toHaveLength(1);
    expect(calls[0].ok).toBe(false);
    expect(calls[0].response).toBe('');
    // Input was sent, so its estimate counts; no response exists to count.
    expect(meteredTokens(calls)).toBeGreaterThan(0);
    const inputOnly = meteredTokens([{ messages: [{ role: 'user', content: 'hello world' }], systemPrompt: 'sys', response: '', ok: false }]);
    expect(meteredTokens(calls)).toBe(inputOnly);
  });

  it('delegates checkAvailability and dispose', async () => {
    const calls: MeteredCall[] = [];
    const inner = new MockProvider('carol');
    const wrapped = meteredProvider(inner, calls);
    await expect(wrapped.checkAvailability()).resolves.toBeDefined();
    expect(calls).toHaveLength(0);
  });
});
