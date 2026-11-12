import { isTransientError, withRetry } from '../../utils/retry.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuthError } from '../../auth/errors.js';
import { SIWC_DIRECT_SCOPE } from '../../auth/siwc-token.js';
import type { AuthLease } from '../../auth/token-manager.js';
import type { CredentialRecord, CredentialStorePort, CredentialTransaction } from '../../auth/types.js';
import { isAdmissibleProvider } from '../../admission/evidence.js';
import { validateConfig, loadConfig } from '../../config/loader.js';
import { getProfile } from '../../gateway/profiles.js';
import { createProvider, resolveParticipants } from '../factory.js';
import { TokenManager } from '../../auth/token-manager.js';
import { CallTimeoutError } from '../deadline.js';
import { GenerationCallError, generationFailureReceipt, IncompleteGenerationError } from './stop-reason.js';
import {
  FORBIDDEN_BODY_KEYS, OPENAI_RESPONSES_URL, OpenAIResponsesProvider, ResponsesCallError,
} from './openai-responses.js';
import type { AuthInjector } from '../../gateway/forwarder.js';

const PARTIAL = 'PARTIAL_SECRET_TEXT';

function jwt(scope: string): string {
  return `aaa.${Buffer.from(JSON.stringify({ scope })).toString('base64url')}.sig`;
}

function lease(token: string, version = 'v1'): AuthLease {
  return {
    credentialVersion: version,
    apply(headers) { headers.authorization = `Bearer ${token}`; },
  };
}

function injector(behavior: { tokens: string[]; refresh?: () => AuthLease | Promise<AuthLease> }): AuthInjector & { refreshes: number } {
  let i = 0;
  const state = { refreshes: 0 };
  const auth: AuthInjector & { refreshes: number } = {
    get refreshes() { return state.refreshes; },
    async acquire() { return lease(behavior.tokens[Math.min(i, behavior.tokens.length - 1)], `v${i + 1}`); },
    async afterUnauthorized() {
      state.refreshes += 1;
      i += 1;
      if (behavior.refresh) return behavior.refresh();
      return lease(behavior.tokens[Math.min(i, behavior.tokens.length - 1)], `v${i + 1}`);
    },
  };
  return auth;
}

function sse(blocks: string[], status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      for (const block of blocks) controller.enqueue(enc.encode(block));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
}

function event(name: string, body: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(body)}\n\n`;
}

function completed(response: Record<string, unknown>): string {
  return event('response.completed', { type: 'response.completed', response: { id: 'resp_1', status: 'completed', model: 'gpt-test', ...response } });
}

class SingleStore implements CredentialStorePort {
  constructor(private readonly record: CredentialRecord | undefined) {}
  load(): CredentialRecord | undefined {
    return this.record ? JSON.parse(JSON.stringify(this.record)) as CredentialRecord : undefined;
  }
  async withExclusive<T>(_ref: unknown, op: (tx: CredentialTransaction) => Promise<T>): Promise<T> {
    return op({ record: this.load()!, commit: async () => {} });
  }
  syncCredentialsDir(): void {}
}

function apiKeyRecord(): CredentialRecord {
  return {
    schemaVersion: 1, revision: 1, credentialVersion: 'v1', providerProfile: 'openai', state: 'ready',
    value: { kind: 'api-key', apiKey: 'sk-test' },
  };
}

function oauthRecord(): CredentialRecord {
  return {
    schemaVersion: 1, revision: 1, credentialVersion: 'v1', providerProfile: 'openai-siwc', state: 'ready',
    clientId: 'oaiapp_test', subject: 'user-1',
    value: {
      kind: 'oauth', accessToken: jwt(`${SIWC_DIRECT_SCOPE} openid`), refreshToken: 'rt',
      scopes: [SIWC_DIRECT_SCOPE], expiresAt: '2027-01-01T00:00:00.000Z',
    },
  };
}

const connection = {
  endpoint: 'https://api.openai.com',
  wire_protocol: 'responses' as const,
  route_profile: 'openai-responses-v1',
  auth_ref: 'cx',
  capability: { generation: 'responses' as const, tools: 'none' as const },
  visibility: 'direct' as const,
  quota_pool: { pool_state: 'unknown' as const },
};

function ctx(record: CredentialRecord | undefined, mode: 'credential' | 'unknown' = 'credential') {
  const store = new SingleStore(record);
  const manager = new TokenManager(store, { now: () => Date.parse('2026-11-02T00:00:00.000Z') });
  return {
    connections: { cx: connection },
    auth: mode === 'unknown'
      ? { cx: { mode: 'unknown' as const } }
      : { cx: { mode: 'credential' as const, scheme: 'bearer', credential_ref: { store: 'witan' as const, id: 'cred' } } },
    store,
    manager,
  };
}

describe('openai-responses profile and loader', () => {
  it('keeps the official path and does not add chatgpt-account-id', () => {
    const profile = getProfile('openai-responses-v1');
    expect(profile.wireProtocol).toBe('responses');
    expect(profile.identityHeaders).toBeUndefined();
    expect(profile.routes.map((r) => [r.incoming.method, r.incoming.path, r.upstream.method, r.upstream.path])).toEqual([
      ['POST', '/v1/responses', 'POST', '/v1/responses'],
    ]);
    expect(getProfile('codex-responses-v1').routes[0].upstream.path).toBe('/backend-api/codex/responses');
  });

  it('accepts responses only with openai-responses-v1, accepts official gemini, and still rejects verified', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-responses-'));
    const write = (body: string) => {
      const path = join(dir, 'c.yaml');
      writeFileSync(path, body);
      return loadConfig(path);
    };
    const ok = write([
      'version: 1',
      'participants:',
      '  p: { transport: openai-responses, connection: cx, model: gpt-test }',
      'roles: { deliberators: [p], decider: p, summarizer: p, verifier: p }',
      'connections:',
      '  cx:',
      '    endpoint: https://api.openai.com',
      '    wire_protocol: responses',
      '    route_profile: openai-responses-v1',
      '    auth_ref: cx',
      '    visibility: direct',
      '    capability: { generation: responses, tools: none }',
      '    quota_pool: { pool_state: unknown }',
      'auth: { cx: { mode: unknown } }',
      '',
    ].join('\n'));
    expect(() => validateConfig(ok)).not.toThrow();

    const cross = write([
      'version: 1',
      'participants: { p: { transport: mock } }',
      'roles: { deliberators: [p], decider: p, summarizer: p, verifier: p }',
      'connections:',
      '  cx:',
      '    endpoint: https://api.openai.com',
      '    wire_protocol: responses',
      '    route_profile: codex-responses-v1',
      '    visibility: direct',
      '    capability: { generation: responses, tools: none }',
      '',
    ].join('\n'));
    expect(() => validateConfig(cross)).toThrow(/openai-responses-v1/);

    const gemini = write([
      'version: 1',
      'participants: { p: { transport: mock } }',
      'roles: { deliberators: [p], decider: p, summarizer: p, verifier: p }',
      'connections:',
      '  cx:',
      '    endpoint: https://generativelanguage.googleapis.com',
      '    wire_protocol: gemini',
      '    route_profile: gemini-generate-content-v1',
      '    visibility: direct',
      '    capability: { generation: gemini, tools: none }',
      '',
    ].join('\n'));
    expect(() => validateConfig(gemini)).not.toThrow();

    const verified = write([
      'version: 1',
      'participants: { p: { transport: mock } }',
      'roles: { deliberators: [p], decider: p, summarizer: p, verifier: p }',
      'connections:',
      '  cx:',
      '    endpoint: https://api.openai.com',
      '    wire_protocol: responses',
      '    route_profile: openai-responses-v1',
      '    visibility: direct',
      '    capability: { generation: responses, tools: none }',
      '    quota_pool: { pool_state: verified }',
      '',
    ].join('\n'));
    expect(() => validateConfig(verified)).toThrow(/UAA-L08/);
  });
});

describe('openai-responses factory', () => {
  it('is no_auth without a usable credential and does not call the network', async () => {
    let called = false;
    const provider = createProvider('p', { transport: 'openai-responses', connection: 'cx', model: 'gpt-test' }, undefined, ctx(undefined, 'unknown'));
    expect(provider.transport).toBe('openai-responses');
    expect(provider.toolPolicy).toBe('disabled');
    expect(isAdmissibleProvider(provider).verified).toBe(true);
    expect(provider.restrictedReadBinding?.()).toBeUndefined();
    const status = await provider.checkAvailability();
    expect(status).toMatchObject({ available: false, reason: 'no_auth' });
    expect(called).toBe(false);
    const resolved = await resolveParticipants(['p'], {
      p: { transport: 'openai-responses', connection: 'cx', model: 'gpt-test' },
    }, (id, cfg) => createProvider(id, cfg, undefined, ctx(undefined, 'unknown')));
    expect(resolved[0].status.reason).toBe('no_auth');
  });

  it('still rejects gateway on the official responses profile when auth is configured', () => {
    expect(() => createProvider('g', { transport: 'gateway', connection: 'cx', model: 'm' }, undefined, ctx(oauthRecord())))
      .toThrow(/only the chat wire protocol/);
  });

  it('keeps codex-cli inadmissible for missing evidence', () => {
    const codex = createProvider('c', { transport: 'codex-cli', model: 'gpt-test' });
    expect(isAdmissibleProvider(codex).reason).toBe('evidence');
  });
});

describe('openai-responses stream', () => {
  function provider(fetchFn: typeof fetch, kind: 'api-key' | 'oauth' = 'oauth', effort?: string, auth?: AuthInjector) {
    return new OpenAIResponsesProvider({
      name: 'p',
      model: 'gpt-requested',
      credentialKind: kind,
      effectiveReasoningEffort: effort,
      auth: auth ?? injector({ tokens: [kind === 'api-key' ? 'sk-test' : jwt(`${SIWC_DIRECT_SCOPE} openid`)] }),
      checkConnection: async () => ({ available: true }),
      fetchFn,
    });
  }

  it('reads only response.completed and records the receipt', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)), headers });
      return sse([
        event('response.output_text.delta', { type: 'response.output_text.delta', delta: PARTIAL }),
        completed({
          output_text: 'final answer',
          usage: {
            input_tokens: 11,
            output_tokens: 7,
            input_tokens_details: { cached_tokens: 2 },
            output_tokens_details: { reasoning_tokens: 3 },
          },
        }),
      ]);
    }) as typeof fetch;
    const reply = await provider(fetchFn, 'oauth', 'high', injector({
      tokens: [jwt(`${SIWC_DIRECT_SCOPE} openid`)],
    })).chatWithReceipt(
      [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'earlier' }],
      'be brief',
    );
    expect(reply.text).toBe('final answer');
    expect(reply.text).not.toContain(PARTIAL);
    expect(reply.receipt).toMatchObject({
      requestedModel: 'gpt-requested',
      reportedModel: 'gpt-test',
      responseId: 'resp_1',
      source: 'direct',
      attempts: 1,
      usage: { input: 11, output: 7, cached: 2, reasoning: 3, basis: 'reported' },
    });
    expect(seen[0].url).toBe(OPENAI_RESPONSES_URL);
    expect(seen[0].url).not.toContain('backend-api');
    expect(seen[0].headers['chatgpt-account-id']).toBeUndefined();
    expect(seen[0].headers.authorization.startsWith('Bearer ')).toBe(true);
    const body = seen[0].body;
    expect(body).toMatchObject({
      model: 'gpt-requested',
      store: false,
      stream: true,
      instructions: 'be brief',
      reasoning: { effort: 'high' },
    });
    expect(body.input).toEqual([
      { role: 'user', content: 'hi' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'earlier' }] },
    ]);
    for (const key of FORBIDDEN_BODY_KEYS) expect(body).not.toHaveProperty(key);
    expect(JSON.stringify(body)).not.toContain('chatgpt-account-id');
  });

  it('leaves missing usage fields unknown and does not backfill the model', async () => {
    const fetchFn = (async () => sse([completed({ output_text: 'ok', usage: { input_tokens: 4 } })])) as typeof fetch;
    const reply = await provider(fetchFn, 'api-key').chatWithReceipt([{ role: 'user', content: 'q' }]);
    expect(reply.receipt.usage).toEqual({ input: 4, basis: 'reported' });
    expect(reply.receipt.usage.output).toBeUndefined();
    expect(reply.receipt.usage.cached).toBeUndefined();
    expect(reply.receipt.usage.reasoning).toBeUndefined();
    const unnamed = await provider((async () => sse([completed({ output_text: 'ok', model: '' })])) as typeof fetch, 'api-key')
      .chatWithReceipt([{ role: 'user', content: 'q' }]);
    expect(unnamed.receipt.reportedModel).toBeNull();
    expect(unnamed.receipt.requestedModel).toBe('gpt-requested');
  });

  it.each([
    ['max_output_tokens', 'token_limit'],
    ['content_filter', 'content_filter'],
  ] as const)('does not return incomplete text for %s', async (reason, kind) => {
    const fetchFn = (async () => sse([event('response.incomplete', {
      type: 'response.incomplete',
      response: {
        id: 'resp_i', status: 'incomplete', output_text: PARTIAL,
        incomplete_details: { reason },
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    })])) as typeof fetch;
    const err = await provider(fetchFn).chatWithReceipt([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteGenerationError);
    expect((err as IncompleteGenerationError).kind).toBe(kind);
    expect(JSON.stringify(err)).not.toContain(PARTIAL);
    expect((err as Error).message).not.toContain(PARTIAL);
    expect((err as IncompleteGenerationError).receipt?.usage.input).toBe(3);
  });

  it('fails closed on max_messages, a failed quota code, a tool-only completion, and a truncated stream', async () => {
    const cases: Array<{ blocks: string[]; code: string; secret: string }> = [
      {
        blocks: [event('response.incomplete', { type: 'response.incomplete', response: { status: 'incomplete', usage: { input_tokens: 3, output_tokens: 1 }, incomplete_details: { reason: 'max_messages' }, output_text: PARTIAL } })],
        code: 'INCOMPLETE',
        secret: PARTIAL,
      },
      {
        blocks: [event('response.failed', { type: 'response.failed', response: { status: 'failed', usage: { input_tokens: 3, output_tokens: 1 }, error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'SECRET_QUOTA' }, output_text: PARTIAL } })],
        code: 'FAILED',
        secret: 'SECRET_QUOTA',
      },
      {
        blocks: [completed({ usage: { input_tokens: 3, output_tokens: 1 }, output: [{ type: 'function_call', name: 'shell', arguments: 'SECRET_ARGS' }] })],
        code: 'NO_OUTPUT',
        secret: 'SECRET_ARGS',
      },
      {
        blocks: [event('response.output_text.delta', { type: 'response.output_text.delta', delta: PARTIAL })],
        code: 'INCOMPLETE',
        secret: PARTIAL,
      },
    ];
    for (const item of cases) {
      const err = await provider((async () => sse(item.blocks)) as typeof fetch)
        .chatWithReceipt([{ role: 'user', content: 'q' }])
        .then(() => null, (e: unknown) => e);
      expect(err, item.code).toBeInstanceOf(ResponsesCallError);
      expect(err).toBeInstanceOf(GenerationCallError);
      expect((err as Error).name).toBe('ResponsesCallError');
      if (item.blocks[0].includes('usage')) {
        expect(generationFailureReceipt(err)?.usage).toMatchObject({ input: 3, output: 1, basis: 'reported' });
      } else {
        expect(generationFailureReceipt(err)).toBeUndefined();
      }
      expect((err as ResponsesCallError).code).toBe(item.code);
      expect(JSON.stringify(err)).not.toContain(item.secret);
      expect((err as Error).message).not.toContain(item.secret);
      if (item.code === 'FAILED') expect((err as Error).message).toContain('subscription_sharing_usage_limit_exceeded');
    }
  });

  it('retries a 401 once for oauth and not for an api key, and hides error bodies', async () => {
    let oauthCalls = 0;
    const auth = injector({ tokens: [jwt(`${SIWC_DIRECT_SCOPE} openid`), jwt(`${SIWC_DIRECT_SCOPE} openid`)] });
    const oauthFetch = (async () => {
      oauthCalls += 1;
      if (oauthCalls === 1) return new Response(JSON.stringify({ error: { message: 'SECRET_BODY' } }), { status: 401 });
      return sse([completed({ output_text: 'after refresh' })]);
    }) as typeof fetch;
    const reply = await provider(oauthFetch, 'oauth', undefined, auth).chatWithReceipt([{ role: 'user', content: 'q' }]);
    expect(reply.text).toBe('after refresh');
    expect(reply.receipt.attempts).toBe(2);
    expect(auth.refreshes).toBe(1);
    expect(oauthCalls).toBe(2);

    let keyCalls = 0;
    const keyAuth = injector({
      tokens: ['sk-test'],
      refresh: () => { throw new AuthError('UPSTREAM_AUTH_REJECTED', 'upstream rejected the api key SECRET_BODY'); },
    });
    const keyFetch = (async () => {
      keyCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'SECRET_BODY' } }), { status: 401 });
    }) as typeof fetch;
    const rejected = await provider(keyFetch, 'api-key', undefined, keyAuth)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(rejected).toBeInstanceOf(ResponsesCallError);
    expect((rejected as ResponsesCallError).code).toBe('UPSTREAM_AUTH_REJECTED');
    expect(keyCalls).toBe(1);
    expect(keyAuth.refreshes).toBe(1);
    expect(JSON.stringify(rejected)).not.toContain('SECRET_BODY');

    const upstream = await provider((async () => new Response(JSON.stringify({ error: { message: 'SECRET_BODY' } }), { status: 500 })) as typeof fetch, 'api-key')
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(upstream).toMatchObject({ code: 'UPSTREAM_ERROR', status: 500 });
    expect(JSON.stringify(upstream)).not.toContain('SECRET_BODY');
    expect((upstream as Error).message).toBe('openai-responses upstream error: HTTP 500');
    expect((upstream as Error).message).not.toContain('upstream_error');
    expect((upstream as Error).message).not.toContain('SECRET_BODY');
  });

  it('puts the HTTP status and OpenAI machine fields on a 429, and drops error.message', async () => {
    const token = 'sk-test-secret-token-value';
    const fetchFn = (async () => new Response(JSON.stringify({
      error: {
        message: `echo ${token} Bearer ya29.secret AIzaSyDummyKey`,
        type: 'rate_limit_error',
        code: 'rate_limit_exceeded',
        param: 'model',
      },
    }), { status: 429, headers: { 'Retry-After': '17' } })) as typeof fetch;
    const err = await provider(fetchFn, 'api-key')
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ResponsesCallError);
    const error = err as ResponsesCallError;
    expect(error.code).toBe('UPSTREAM_ERROR');
    expect(error.status).toBe(429);
    expect(error.upstreamCode).toBe('rate_limit_exceeded');
    expect(error.retryHeaders).toEqual({ 'retry-after': '17' });
    expect(error.message).toBe(
      'openai-responses upstream error: HTTP 429 (type=rate_limit_error, code=rate_limit_exceeded, param=model, retry_after=17)',
    );
    expect(error.message).toContain('HTTP 429');
    expect(error.message).toContain('rate_limit_exceeded');
    expect(error.message).toContain('rate_limit_error');
    expect(error.message).not.toContain(token);
    expect(error.message).not.toContain('sk-');
    expect(error.message).not.toContain('AIza');
    expect(error.message).not.toContain('Bearer');
    expect(error.message).not.toContain('echo');
    expect(JSON.stringify(error)).not.toContain(token);
  });

  it('reports only the HTTP status when the error body is not JSON', async () => {
    const fetchFn = (async () => new Response('plain failure sk-secret-token', { status: 500 })) as typeof fetch;
    const err = await provider(fetchFn, 'api-key')
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ResponsesCallError);
    const error = err as ResponsesCallError;
    expect(error.code).toBe('UPSTREAM_ERROR');
    expect(error.status).toBe(500);
    expect(error.message).toBe('openai-responses upstream error: HTTP 500');
    expect(error.message).not.toContain('plain');
    expect(error.message).not.toContain('sk-');
  });

  it('reports only the HTTP status when the error body cannot be read', async () => {
    const fetchFn = (async () => new Response(new ReadableStream({
      pull(controller) { controller.error(new Error('read exploded sk-secret-token')); },
    }), { status: 500 })) as typeof fetch;
    const err = await provider(fetchFn, 'api-key')
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect((err as ResponsesCallError).code).toBe('UPSTREAM_ERROR');
    expect((err as ResponsesCallError).status).toBe(500);
    expect((err as Error).message).toBe('openai-responses upstream error: HTTP 500');
    expect((err as Error).message).not.toContain('sk-');
    expect((err as Error).message).not.toContain('exploded');
  });

  it('does not append a Retry-After value that looks like a token', async () => {
    const fetchFn = (async () => new Response('nope', {
      status: 429,
      headers: { 'retry-after': 'sk-not-a-delay' },
    })) as typeof fetch;
    const err = await provider(fetchFn, 'api-key')
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect((err as Error).message).toBe('openai-responses upstream error: HTTP 429');
    expect((err as ResponsesCallError).retryHeaders).toBeUndefined();
    expect((err as Error).message).not.toContain('sk-');
  });

  it('keeps an HTTP-date Retry-After and reads at most 8 KiB of the error body', async () => {
    let pulls = 0;
    let cancelled = false;
    const fetchFn = (async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024).fill(0x78));
        if (pulls > 64) controller.close();
      },
      cancel() { cancelled = true; },
    }), { status: 429, headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' } })) as typeof fetch;
    const err = await provider(fetchFn, 'api-key')
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect((err as ResponsesCallError).code).toBe('UPSTREAM_ERROR');
    expect((err as Error).message).toBe(
      'openai-responses upstream error: HTTP 429 (retry_after=Wed, 21 Oct 2015 07:28:00 GMT)',
    );
    expect(pulls).toBeLessThanOrEqual(9);
    expect(pulls).toBeGreaterThan(0);
    expect(cancelled).toBe(true);
  });

  it('drops a whitelisted field that itself contains a token', async () => {
    const fetchFn = (async () => new Response(JSON.stringify({
      error: {
        type: 'sk-super-secret',
        code: 'rate_limit_exceeded',
        param: 'AIzaSyDummyKey',
        status: 'Bearer-token',
        message: 'ignored',
      },
    }), { status: 429 })) as typeof fetch;
    const err = await provider(fetchFn, 'api-key')
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect((err as ResponsesCallError).code).toBe('UPSTREAM_ERROR');
    expect((err as Error).message).toBe('openai-responses upstream error: HTTP 429 (code=rate_limit_exceeded)');
    expect((err as Error).message).not.toContain('sk-');
    expect((err as Error).message).not.toContain('AIza');
    expect((err as Error).message).not.toContain('Bearer');
  });

  it('does not wait on an error body after the call deadline', async () => {
    const fetchFn = (async () => new Response(new ReadableStream({
      pull() { return new Promise(() => {}); },
    }), { status: 429 })) as typeof fetch;
    const stalled = new OpenAIResponsesProvider({
      name: 'p',
      model: 'gpt-requested',
      credentialKind: 'api-key',
      auth: injector({ tokens: ['sk-test'] }),
      checkConnection: async () => ({ available: true }),
      fetchFn,
      timeoutMs: 50,
    });
    const err = await stalled.chatWithReceipt([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CallTimeoutError);
  });

  it('keeps the reasoning-effort note on a 400', async () => {
    const fetchFn = (async () => new Response(JSON.stringify({
      error: { message: 'nope', type: 'invalid_request_error', code: 'invalid_value', param: 'reasoning.effort' },
    }), { status: 400 })) as typeof fetch;
    const err = await provider(fetchFn, 'api-key', 'xhigh')
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ResponsesCallError);
    const error = err as ResponsesCallError;
    expect(error.code).toBe('UPSTREAM_ERROR');
    expect(error.status).toBe(400);
    expect(error.message).toBe(
      'openai-responses upstream error: HTTP 400 (type=invalid_request_error, code=invalid_value, param=reasoning.effort)' +
      ' [witan note: reasoning.effort "xhigh" was sent with this request; ' +
      'a strict endpoint may have rejected it. The request was not retried without it.]',
    );
    expect(error.message).not.toContain('nope');
  });

  it.each(['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', undefined])('classifies fetch failure %s and preserves its cause', async (code) => {
    const original = new TypeError('fetch failed', code ? { cause: { code } } : undefined);
    const p = provider(async () => { throw original; });
    const error = await p.chat([{ role: 'user', content: 'hi' }]).catch((err: unknown) => err);
    if (code === 'ECONNREFUSED') {
      expect(error).toMatchObject({ code: 'LOCAL_UNREACHABLE', cause: original });
      expect(isTransientError(error)).toBe(false);
    } else {
      expect(error).not.toMatchObject({ code: 'LOCAL_UNREACHABLE' });
      expect(code ? (error as Error).cause : error).toBe(original);
      expect(isTransientError(error)).toBe(true);
      let sends = 0;
      await expect(withRetry(async () => {
        if (++sends === 1) throw error;
        return 'ok';
      }, { backoffMs: [0] })).resolves.toBe('ok');
      expect(sends).toBe(2);
    }
    expect((await p.checkAvailability()).reason).toBe(code === 'ECONNREFUSED' ? 'local-unreachable' : 'error');
  });

  it('labels a refused connection local-unreachable', async () => {
    const err = await provider((async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }) as typeof fetch, 'api-key').chatWithReceipt([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'LOCAL_UNREACHABLE' });
    expect((err as Error).message).toBe('openai-responses local-unreachable');
    expect((err as Error).message).not.toContain('upstream_error');
    expect(JSON.stringify(err)).not.toContain('ECONNREFUSED');
  });

  it('does not send when the oauth token lacks the direct-use scope', async () => {
    let called = false;
    const auth = injector({ tokens: [jwt('openid profile')] });
    const err = await provider((async () => { called = true; return sse([completed({ output_text: 'no' })]); }) as typeof fetch, 'oauth', undefined, auth)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(called).toBe(false);
    expect((err as ResponsesCallError).code).toBe('UPSTREAM_AUTH_REJECTED');
    expect((err as Error).message).toContain(SIWC_DIRECT_SCOPE);
  });
});
