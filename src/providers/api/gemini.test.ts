import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiApiProvider } from './gemini.js';

const provider = () => new GeminiApiProvider({ name: 'test', apiKey: 'test', model: 'gemini-test' });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('Gemini API availability retry', () => {
  it.each([429, 500, 503])('retries HTTP %s and releases the failed body', async (status) => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(8192)); },
      cancel,
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(body, { status }))
      .mockResolvedValueOnce(Response.json({ models: [{ name: 'models/gemini-test' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const result = provider().checkAvailability();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ available: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([400, 403, 429, 503])('preserves final availability classification for %s', async (status) => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => Response.json({}, { status }));
    vi.stubGlobal('fetch', fetchMock);
    const result = provider().checkAvailability();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ available: false, reason: status === 429 ? 'quota_exhausted' : status === 503 ? 'error' : 'no_auth' });
    expect(fetchMock).toHaveBeenCalledTimes(status === 429 || status === 503 ? 2 : 1);
  });

  it('does not retry a permanent quota failure', async () => {
    const fetchMock = vi.fn(async () => Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await provider().checkAvailability()).toMatchObject({ reason: 'quota_exhausted' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
