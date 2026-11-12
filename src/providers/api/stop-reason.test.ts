/**
 * A token-limit or content-filter stop must fail the attempt.
 * The partial text must not come back as a completed answer.
 */
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayClient } from '../../gateway/client.js';
import { GatewayApiProvider } from './gateway.js';
import { GeminiApiProvider } from './gemini.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { assertCompleteGeneration, GenerationCallError, generationFailureReceipt, IncompleteGenerationError } from './stop-reason.js';

afterEach(() => vi.unstubAllGlobals());

const PARTIAL = 'TRUNCATED_PARTIAL_ANSWER';

function rejection(err: unknown): IncompleteGenerationError {
  expect(err).toBeInstanceOf(IncompleteGenerationError);
  const incomplete = err as IncompleteGenerationError;
  expect(incomplete.message).not.toContain(PARTIAL);
  return incomplete;
}

describe('stop-reason vocabulary', () => {
  it.each(['length', 'LENGTH', 'max_tokens', 'MAX_TOKENS'])('%s is a token limit', (reason) => {
    expect(() => assertCompleteGeneration('t', reason)).toThrow(IncompleteGenerationError);
    try {
      assertCompleteGeneration('t', reason);
    } catch (err) {
      expect((err as IncompleteGenerationError).kind).toBe('token_limit');
      expect((err as IncompleteGenerationError).stopReason).toBe(reason);
    }
  });

  it.each([
    'content_filter', 'SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST',
    'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY',
  ])('%s is a content filter', (reason) => {
    try {
      assertCompleteGeneration('t', reason);
      expect.fail('expected incomplete generation');
    } catch (err) {
      expect(err).toBeInstanceOf(IncompleteGenerationError);
      expect((err as IncompleteGenerationError).kind).toBe('content_filter');
      expect((err as IncompleteGenerationError).stopReason).toBe(reason);
    }
  });

  it.each([undefined, null, '', '  ', 'stop', 'STOP', 'end_turn', 'stop_sequence', 'tool_calls', 'OTHER'])(
    'does not invent a failure from %j',
    (reason) => {
      expect(() => assertCompleteGeneration('t', reason)).not.toThrow();
    },
  );
});

describe('openai-compatible', () => {
  function provider(): OpenAICompatibleProvider {
    return new OpenAICompatibleProvider({ name: 'a', apiKey: 'controlled', model: 'm' });
  }
  function stub(body: Record<string, unknown>): void {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })));
  }
  const choice = (finish: string | null | undefined, content: string | null) => ({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 0,
    model: 'served',
    choices: [{ index: 0, message: { role: 'assistant', content }, ...(finish === undefined ? {} : { finish_reason: finish }) }],
  });

  it('keeps reported usage on an empty answer', async () => {
    stub({ ...choice('stop', '  '), usage: { prompt_tokens: 4, completion_tokens: 8 } });
    const p = provider();
    const err = await p.chatWithReceipt([{ role: 'user', content: 'q' }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GenerationCallError);
    expect(err).toMatchObject({ code: 'NO_OUTPUT', message: 'Empty response from OpenAI-compatible endpoint' });
    expect(generationFailureReceipt(err)?.usage).toMatchObject({ input: 4, output: 8, basis: 'reported' });
  });

  it('rejects a length stop, keeps reported usage, and does not return the partial text', async () => {
    stub({ ...choice('length', PARTIAL), usage: { prompt_tokens: 4, completion_tokens: 80 } });
    const err = await provider().chat([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    const incomplete = rejection(err);
    expect(incomplete.kind).toBe('token_limit');
    expect(incomplete.stopReason).toBe('length');
    expect(incomplete.message).toContain('openai-compatible');
    expect(incomplete.receipt?.usage).toMatchObject({ input: 4, output: 80, basis: 'reported' });
    expect(JSON.stringify(incomplete.receipt)).not.toContain(PARTIAL);
  });

  it('rejects content_filter even when the body is empty', async () => {
    stub(choice('content_filter', null));
    const err = await provider().chatWithReceipt([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(rejection(err).kind).toBe('content_filter');
  });

  it('rejects max_tokens, the same limit under another name', async () => {
    stub(choice('max_tokens', PARTIAL));
    const err = await provider().chat([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(rejection(err)).toMatchObject({ kind: 'token_limit', stopReason: 'max_tokens' });
  });

  it('returns a natural stop, and a reply that omits finish_reason', async () => {
    stub(choice('stop', 'hello'));
    await expect(provider().chat([{ role: 'user', content: 'q' }])).resolves.toBe('hello');
    stub(choice(undefined, 'hello'));
    await expect(provider().chat([{ role: 'user', content: 'q' }])).resolves.toBe('hello');
  });
});

describe('gemini-api', () => {
  function provider(): GeminiApiProvider {
    return new GeminiApiProvider({ name: 'g', apiKey: 'k', model: 'gemini-test' });
  }
  function stub(body: Record<string, unknown>): void {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })));
  }
  const candidate = (finishReason: string | undefined, text: string) => ({
    candidates: [{
      index: 0,
      content: { role: 'model', parts: [{ text }] },
      ...(finishReason === undefined ? {} : { finishReason }),
    }],
  });

  it('keeps reported usage on an empty answer', async () => {
    stub({ ...candidate('STOP', '  '), usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 8 } });
    const p = provider();
    const err = await p.chatWithReceipt([{ role: 'user', content: 'q' }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GenerationCallError);
    expect(err).toMatchObject({ code: 'NO_OUTPUT', message: 'Gemini returned empty response' });
    expect(generationFailureReceipt(err)?.usage).toMatchObject({ input: 4, output: 8, basis: 'reported' });
  });

  it('rejects MAX_TOKENS instead of returning the SDK text', async () => {
    stub({
      ...candidate('MAX_TOKENS', PARTIAL),
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 40 },
    });
    const err = await provider().chat([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    const incomplete = rejection(err);
    expect(incomplete.kind).toBe('token_limit');
    expect(incomplete.stopReason).toBe('MAX_TOKENS');
    expect(incomplete.message).toContain('gemini-api');
    expect(incomplete.receipt?.usage).toMatchObject({ input: 5, output: 40, basis: 'reported' });
    expect(JSON.stringify(incomplete.receipt)).not.toContain(PARTIAL);
  });

  it('rejects SAFETY and BLOCKLIST (the SDK still returns BLOCKLIST text)', async () => {
    stub(candidate('SAFETY', PARTIAL));
    expect(rejection(await provider().chat([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e)).kind)
      .toBe('content_filter');
    stub(candidate('BLOCKLIST', PARTIAL));
    const err = await provider().chatWithReceipt([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(rejection(err)).toMatchObject({ kind: 'content_filter', stopReason: 'BLOCKLIST' });
  });

  it('rejects a prompt-level block when there is no candidate', async () => {
    stub({ promptFeedback: { blockReason: 'OTHER' } });
    const err = await provider().chat([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(rejection(err)).toMatchObject({ kind: 'content_filter', stopReason: 'OTHER' });
  });

  it('returns STOP, and a candidate that omits finishReason', async () => {
    stub(candidate('STOP', 'hello'));
    await expect(provider().chat([{ role: 'user', content: 'q' }])).resolves.toBe('hello');
    stub(candidate(undefined, 'hello'));
    await expect(provider().chat([{ role: 'user', content: 'q' }])).resolves.toBe('hello');
  });
});

describe('gateway', () => {
  function clientReturning(body: unknown): GatewayClient {
    return {
      async send() {
        return {
          status: 200,
          headers: {},
          attempts: 1,
          body: Readable.from([Buffer.from(JSON.stringify(body))]),
        };
      },
    };
  }
  function provider(body: unknown): GatewayApiProvider {
    return new GatewayApiProvider({
      name: 'gw',
      model: 'm',
      client: clientReturning(body),
      endpoint: 'http://127.0.0.1:9',
      incomingPath: '/v1/chat/completions',
      checkConnection: async () => ({ available: true }),
    });
  }
  const choice = (finish: string | undefined, content: string) => ({
    id: 'chatcmpl-1',
    model: 'served',
    choices: [{ message: { role: 'assistant', content }, ...(finish === undefined ? {} : { finish_reason: finish }) }],
  });

  it('keeps reported usage on an empty answer', async () => {
    const p = provider({ ...choice('stop', '  '), usage: { prompt_tokens: 4, completion_tokens: 8 } });
    const err = await p.chatWithReceipt([{ role: 'user', content: 'q' }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GenerationCallError);
    expect(err).toMatchObject({ code: 'NO_OUTPUT', message: 'Empty response from gateway endpoint' });
    expect(generationFailureReceipt(err)?.usage).toMatchObject({ input: 4, output: 8, basis: 'reported' });
  });

  it('rejects length and content_filter', async () => {
    const length = await provider({
      ...choice('length', PARTIAL),
      usage: { prompt_tokens: 6, completion_tokens: 70 },
    }).chat([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(rejection(length)).toMatchObject({ kind: 'token_limit', stopReason: 'length' });
    expect((length as IncompleteGenerationError).message).toContain('gateway');
    expect((length as IncompleteGenerationError).receipt?.usage).toMatchObject({ input: 6, output: 70, basis: 'reported' });
    expect(JSON.stringify((length as IncompleteGenerationError).receipt)).not.toContain(PARTIAL);
    const filtered = await provider(choice('content_filter', PARTIAL)).chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(rejection(filtered)).toMatchObject({ kind: 'content_filter', stopReason: 'content_filter' });
  });

  it('returns a natural stop, and a reply that omits finish_reason', async () => {
    await expect(provider(choice('stop', 'hello')).chat([{ role: 'user', content: 'q' }])).resolves.toBe('hello');
    await expect(provider(choice(undefined, 'hello')).chat([{ role: 'user', content: 'q' }])).resolves.toBe('hello');
  });
});

it('does not extract receipts from unrelated errors', () => {
  expect(generationFailureReceipt(null)).toBeUndefined();
  expect(generationFailureReceipt({ receipt: { usage: {} } })).toBeUndefined();
  expect(generationFailureReceipt(new GenerationCallError('FAILED', 'failed'))).toBeUndefined();
});
