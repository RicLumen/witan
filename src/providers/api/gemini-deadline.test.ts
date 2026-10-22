import { afterEach, expect, it, vi } from 'vitest';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { GeminiApiProvider } from './gemini.js';
import { deliberateV2 } from '../../consensus/protocol.js';
import type { WitanConfig } from '../../config/types.js';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function stalledProvider(name: string) {
  const provider = new GeminiApiProvider({ name, model: 'fake', apiKey: 'fake' });
  vi.spyOn(provider, 'checkAvailability').mockResolvedValue({ available: true });
  return provider;
}
function stallSdk() {
  const signals: AbortSignal[] = [];
  const sendMessage = vi.fn((_text, options) => {
    signals.push(options.signal);
    return new Promise(() => {}); // Deliberately ignores abort: the wrapper must still terminate.
  });
  vi.spyOn(GoogleGenerativeAI.prototype, 'getGenerativeModel').mockReturnValue({
    startChat: () => ({ sendMessage }),
  } as unknown as ReturnType<GoogleGenerativeAI['getGenerativeModel']>);
  return { signals, sendMessage };
}

it('bounds a stalled SDK generation to ten minutes and aborts its signal', async () => {
  vi.useFakeTimers();
  const { signals, sendMessage } = stallSdk();
  const pending = stalledProvider('p').chat([{ role: 'user', content: 'q' }]);
  const rejected = expect(pending).rejects.toThrow('Gemini generation timed out');
  await vi.advanceTimersByTimeAsync(600000);
  await rejected;
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(signals[0].aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('terminates v2 when every Gemini generation stalls', async () => {
  vi.useFakeTimers();
  const { signals } = stallSdk();
  const config: WitanConfig = {
    version: 1,
    participants: { a: { transport: 'mock' }, b: { transport: 'mock' }, c: { transport: 'mock' } },
    roles: { deliberators: ['a', 'b', 'c'], decider: 'c', summarizer: 'c', verifier: 'b' },
    consensus_v2: { K_select: 1 },
  };
  const pending = deliberateV2('topic', config, { createProvider: id => stalledProvider(id) });
  await vi.advanceTimersByTimeAsync(600000);
  expect((await pending).status).toBe('blocked');
  expect(signals).toHaveLength(3);
  expect(signals.every(s => s.aborted)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
