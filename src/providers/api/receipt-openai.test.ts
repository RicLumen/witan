/**
 * S1 receipt mapping (OpenAI-compatible adapter): the response's model
 * field becomes reportedModel as received, usage fields map to the
 * receipt, and missing fields stay missing (never zero-filled or
 * backfilled with the requested name).
 */
import { afterEach, expect, it, vi } from 'vitest';
import { createProvider } from '../factory.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';

afterEach(() => vi.unstubAllGlobals());

function stubChatCompletion(body: Record<string, unknown>): void {
  vi.stubGlobal('fetch', vi.fn(async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })));
}

const baseBody = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 0,
  model: 'served-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  usage: {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    prompt_tokens_details: { cached_tokens: 3 },
    completion_tokens_details: { reasoning_tokens: 2 },
  },
};

it('maps model + usage to the receipt and keeps chat() returning text', async () => {
  stubChatCompletion(baseBody);
  const provider = new OpenAICompatibleProvider({ name: 'a', apiKey: 'controlled', model: 'req-model' });
  const reply = await provider.chatWithReceipt([{ role: 'user', content: 'q' }]);
  expect(reply.text).toBe('hello');
  expect(reply.receipt.requestedModel).toBe('req-model');
  expect(reply.receipt.reportedModel).toBe('served-model');
  expect(reply.receipt.usage).toEqual({ input: 10, output: 5, cached: 3, reasoning: 2, basis: 'reported' });
  expect(reply.receipt.responseId).toBe('chatcmpl-1');
  expect(reply.receipt.source).toBe('direct');

  stubChatCompletion(baseBody);
  await expect(provider.chat([{ role: 'user', content: 'q' }])).resolves.toBe('hello');
});

it('leaves reportedModel null and usage unknown when the endpoint omits them', async () => {
  stubChatCompletion({
    id: 'chatcmpl-2',
    object: 'chat.completion',
    created: 0,
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  });
  const provider = new OpenAICompatibleProvider({ name: 'a', apiKey: 'controlled', model: 'req-model' });
  const reply = await provider.chatWithReceipt([{ role: 'user', content: 'q' }]);
  expect(reply.receipt.reportedModel).toBeNull();
  expect(reply.receipt.usage).toEqual({ input: undefined, output: undefined, cached: undefined, reasoning: undefined, basis: 'unknown' });
});

it('reads upstream_reported and does not let a declaration relabel the default endpoint', async () => {
  stubChatCompletion({ ...baseBody, upstream_reported: false });
  const provider = new OpenAICompatibleProvider({ name: 'a', apiKey: 'controlled', model: 'req-model' });
  const reply = await provider.chatWithReceipt([{ role: 'user', content: 'q' }]);
  expect(reply.receipt.source).toBe('direct');
  expect(reply.receipt.reportedModel).toBe('served-model');
  expect(reply.receipt.upstreamReported).toBe(false);
});

it('receiptSource 默认规则：未声明 + 自定义 baseURL → unknown，不冒充 direct（S1 round-1 P1-2）', async () => {
  stubChatCompletion({ id: 'r', model: 'm', choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } });
  const p = new OpenAICompatibleProvider({ name: 'x', apiKey: 'k', model: 'm', baseURL: 'https://proxy.example/v1' });
  const reply = await p.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
  expect(reply.receipt.source).toBe('unknown');
});
it('receiptSource 默认规则：未声明 + 默认端点 → direct', async () => {
  stubChatCompletion({ id: 'r', model: 'm', choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } });
  const p = new OpenAICompatibleProvider({ name: 'x', apiKey: 'k', model: 'm' });
  const reply = await p.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
  expect(reply.receipt.source).toBe('direct');
});
it('receiptSource 默认规则：OPENAI_BASE_URL 环境变量端点 → unknown，且请求确实发往该端点（S1 round-2 P1）', async () => {
  const prev = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = 'https://gateway.example/v1';
  try {
    let seenUrl = '';
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      seenUrl = String(url);
      return new Response(JSON.stringify({ id: 'r', model: 'm', choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const p = new OpenAICompatibleProvider({ name: 'x', apiKey: 'k', model: 'm' });
    const reply = await p.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
    expect(seenUrl).toContain('gateway.example');
    expect(reply.receipt.source).toBe('unknown');
  } finally {
    if (prev === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = prev;
  }
});
it('receiptSource 时序：构造后、首次调用前 env 变化，来源与实际端点同步判定（S1 round-3 P1）', async () => {
  const prev = process.env.OPENAI_BASE_URL;
  const body = { id: 'r', model: 'm', choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } };
  try {
    // 构造时无 env，首次调用前设网关：SDK 走网关，来源必须同步为 unknown（不再是旧的 direct）。
    delete process.env.OPENAI_BASE_URL;
    const p = new OpenAICompatibleProvider({ name: 'x', apiKey: 'k', model: 'm' });
    process.env.OPENAI_BASE_URL = 'https://gateway.example/v1';
    let seenUrl = '';
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      seenUrl = String(url);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const reply = await p.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
    expect(seenUrl).toContain('gateway.example');
    expect(reply.receipt.source).toBe('unknown');
    // 反向：构造时有 env，首次调用前删 env：SDK 走默认端点，来源同步为 direct。
    process.env.OPENAI_BASE_URL = 'https://gateway.example/v1';
    const p2 = new OpenAICompatibleProvider({ name: 'x', apiKey: 'k', model: 'm' });
    delete process.env.OPENAI_BASE_URL;
    seenUrl = '';
    const reply2 = await p2.chatWithReceipt!([{ role: 'user', content: 'hi' }]);
    expect(seenUrl).not.toContain('gateway.example');
    expect(reply2.receipt.source).toBe('direct');
  } finally {
    if (prev === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = prev;
  }
});

it('factory ignores receipt_source on a custom base URL (transport source stays unknown)', async () => {
  stubChatCompletion(baseBody);
  const provider = createProvider('m', {
    transport: 'openai-compatible', model: 'codex/gpt-5.6-sol',
    base_url: 'http://127.0.0.1:3425/v1', api_key: 'local', receipt_source: 'gateway',
  });
  const reply = await provider.chatWithReceipt!([{ role: 'user', content: 'q' }]);
  expect(reply.receipt.source).toBe('unknown');
});

it('factory ignores receipt_source on the default endpoint (transport source stays direct)', async () => {
  const prev = process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_BASE_URL;
  try {
    stubChatCompletion(baseBody);
    const provider = createProvider('m', {
      transport: 'openai-compatible', model: 'm', api_key: 'k', receipt_source: 'gateway',
    });
    const reply = await provider.chatWithReceipt!([{ role: 'user', content: 'q' }]);
    expect(reply.receipt.source).toBe('direct');
  } finally {
    if (prev === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = prev;
  }
});

it('factory leaves inference intact when receipt_source is undeclared (custom baseURL -> unknown)', async () => {
  stubChatCompletion(baseBody);
  const provider = createProvider('m', {
    transport: 'openai-compatible', model: 'm',
    base_url: 'https://proxy.example/v1', api_key: 'k',
  });
  const reply = await provider.chatWithReceipt!([{ role: 'user', content: 'q' }]);
  expect(reply.receipt.source).toBe('unknown');
});

it('factory leaves inference intact when receipt_source is undeclared (default endpoint -> direct)', async () => {
  const prev = process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_BASE_URL;
  try {
    stubChatCompletion(baseBody);
    const provider = createProvider('m', { transport: 'openai-compatible', model: 'm', api_key: 'k' });
    const reply = await provider.chatWithReceipt!([{ role: 'user', content: 'q' }]);
    expect(reply.receipt.source).toBe('direct');
  } finally {
    if (prev === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = prev;
  }
});

it('factory inference follows an env endpoint too (OPENAI_BASE_URL -> unknown)', async () => {
  const prev = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = 'https://gateway.example/v1';
  try {
    stubChatCompletion(baseBody);
    const provider = createProvider('m', { transport: 'openai-compatible', model: 'm', api_key: 'k' });
    const reply = await provider.chatWithReceipt!([{ role: 'user', content: 'q' }]);
    expect(reply.receipt.source).toBe('unknown');
  } finally {
    if (prev === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = prev;
  }
});
