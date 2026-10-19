import { afterEach, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { GeminiApiProvider } from './gemini.js';

afterEach(() => vi.unstubAllGlobals());

for (const transport of ['openai', 'gemini']) {
  it.each(['chat', 'preflight'])(`R03 ${transport}: cancellation aborts the actual %s HTTP request`, async (phase) => {
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    let requestSignal: AbortSignal | undefined;
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;
      start();
      return new Promise<Response>((_resolve, reject) => {
        if (!requestSignal) { reject(new Error('request is missing its cancellation signal')); return; }
        requestSignal.addEventListener('abort', () => reject(new DOMException('Request aborted', 'AbortError')), { once: true });
      });
    });
    vi.stubGlobal('fetch', fetcher);
    const provider = transport === 'openai'
      ? new OpenAICompatibleProvider({ name: 'a', apiKey: 'controlled', model: 'm' })
      : new GeminiApiProvider({ name: 'a', apiKey: 'controlled', model: 'm' });
    const controller = new AbortController();
    const pending = phase === 'chat' ? provider.chat([{ role: 'user', content: 'q' }], undefined, { signal: controller.signal })
      : provider.checkAvailability({ signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow(/abort|cancel/i);
    await started;
    expect(requestSignal).toBeDefined(); controller.abort(); await rejected;
    expect(requestSignal!.aborted).toBe(true); expect(fetcher).toHaveBeenCalledTimes(1);
  });
}
