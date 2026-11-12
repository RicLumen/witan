import { isTransientError, withRetry } from '../../utils/retry.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuthError } from '../../auth/errors.js';
import type { AuthLease } from '../../auth/token-manager.js';
import type { CredentialRecord, CredentialStorePort, CredentialTransaction } from '../../auth/types.js';
import { isAdmissibleProvider } from '../../admission/evidence.js';
import { validateConfig, loadConfig } from '../../config/loader.js';
import { getProfile } from '../../gateway/profiles.js';
import { createProvider } from '../factory.js';
import { TokenManager } from '../../auth/token-manager.js';
import { IncompleteGenerationError } from './stop-reason.js';
import {
  FORBIDDEN_BODY_KEYS, GEMINI_ORIGIN, GeminiCallError, GeminiGenerateProvider,
} from './gemini-generate.js';
import type { AuthInjector } from '../../gateway/forwarder.js';

const PARTIAL = 'PARTIAL_SECRET_TEXT';

function lease(token: string, project?: string): AuthLease {
  return {
    credentialVersion: 'v1',
    accountId: project,
    apply(headers) {
      headers.authorization = `Bearer ${token}`;
      if (project) headers['x-goog-user-project'] = project;
    },
  };
}

function injector(behavior: { tokens: string[]; project?: string; refresh?: () => AuthLease | Promise<AuthLease> }): AuthInjector & { refreshes: number } {
  let i = 0;
  const state = { refreshes: 0 };
  return {
    get refreshes() { return state.refreshes; },
    async acquire() { return lease(behavior.tokens[Math.min(i, behavior.tokens.length - 1)], behavior.project); },
    async afterUnauthorized() {
      state.refreshes += 1;
      i += 1;
      if (behavior.refresh) return behavior.refresh();
      return lease(behavior.tokens[Math.min(i, behavior.tokens.length - 1)], behavior.project);
    },
  };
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

function data(body: unknown): string {
  return `data: ${JSON.stringify(body)}\n\n`;
}

function chunk(opts: {
  text?: string;
  thought?: string;
  finishReason?: string;
  continuationToken?: string;
  usage?: Record<string, number>;
  modelVersion?: string;
  responseId?: string;
  blockReason?: string;
  functionCall?: boolean;
}): string {
  const parts: unknown[] = [];
  if (opts.thought !== undefined) parts.push({ text: opts.thought, thought: true });
  if (opts.text !== undefined) parts.push({ text: opts.text });
  if (opts.functionCall) parts.push({ functionCall: { name: 'shell', args: { secret: 'SECRET_ARGS' } } });
  const candidate: Record<string, unknown> = {};
  if (parts.length > 0) candidate.content = { role: 'model', parts };
  if (opts.finishReason) candidate.finishReason = opts.finishReason;
  if (opts.continuationToken) candidate.continuationToken = opts.continuationToken;
  const body: Record<string, unknown> = {};
  if (Object.keys(candidate).length > 0) body.candidates = [candidate];
  if (opts.usage) body.usageMetadata = opts.usage;
  if (opts.modelVersion !== undefined) body.modelVersion = opts.modelVersion;
  if (opts.responseId) body.responseId = opts.responseId;
  if (opts.blockReason) body.promptFeedback = { blockReason: opts.blockReason };
  return data(body);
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
    schemaVersion: 1, revision: 1, credentialVersion: 'v1', providerProfile: 'gemini', state: 'ready',
    value: { kind: 'api-key', apiKey: 'gk-test' },
  };
}

const connection = {
  endpoint: GEMINI_ORIGIN,
  wire_protocol: 'gemini' as const,
  route_profile: 'gemini-generate-content-v1',
  auth_ref: 'gx',
  capability: { generation: 'gemini' as const, tools: 'none' as const },
  visibility: 'direct' as const,
  quota_pool: { pool_state: 'unknown' as const },
};

function ctx(record: CredentialRecord | undefined, mode: 'credential' | 'unknown' = 'credential') {
  const store = new SingleStore(record);
  const manager = new TokenManager(store, { now: () => Date.parse('2026-11-02T00:00:00.000Z') });
  return {
    connections: { gx: connection },
    auth: mode === 'unknown'
      ? { gx: { mode: 'unknown' as const } }
      : { gx: { mode: 'credential' as const, scheme: 'bearer', credential_ref: { store: 'witan' as const, id: 'cred' } } },
    store,
    manager,
  };
}

describe('gemini-generate profile and loader', () => {
  it('uses the official stream path and not v1internal', () => {
    const profile = getProfile('gemini-generate-content-v1');
    expect(profile.wireProtocol).toBe('gemini');
    expect(profile.routes.map((r) => [r.incoming.method, r.incoming.path, r.upstream.path])).toEqual([
      ['POST', '/v1beta/models/{model}:streamGenerateContent', '/v1beta/models/{model}:streamGenerateContent'],
    ]);
    expect(JSON.stringify(profile)).not.toContain('v1internal');
    expect(JSON.stringify(profile)).not.toContain('aiplatform.googleapis.com');
    expect(getProfile('agy-internal-v1').routes.some((r) => r.upstream.path.includes('v1internal'))).toBe(true);
  });

  it('accepts gemini only with gemini-generate-content-v1 and still rejects crosses and verified', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-gemini-'));
    const write = (body: string) => {
      const path = join(dir, `c-${Math.random().toString(16).slice(2)}.yaml`);
      writeFileSync(path, body);
      return loadConfig(path);
    };
    const ok = write([
      'version: 1',
      'participants:',
      '  p: { transport: gemini-generate, connection: gx, model: gemini-3.8-flash }',
      'roles: { deliberators: [p], decider: p, summarizer: p, verifier: p }',
      'connections:',
      '  gx:',
      '    endpoint: https://generativelanguage.googleapis.com',
      '    wire_protocol: gemini',
      '    route_profile: gemini-generate-content-v1',
      '    auth_ref: gx',
      '    visibility: direct',
      '    capability: { generation: gemini, tools: none }',
      '    quota_pool: { pool_state: unknown }',
      'auth: { gx: { mode: unknown } }',
      '',
    ].join('\n'));
    expect(() => validateConfig(ok)).not.toThrow();

    const agy = write([
      'version: 1',
      'participants: { p: { transport: mock } }',
      'roles: { deliberators: [p], decider: p, summarizer: p, verifier: p }',
      'connections:',
      '  gx:',
      '    endpoint: https://generativelanguage.googleapis.com',
      '    wire_protocol: gemini',
      '    route_profile: agy-internal-v1',
      '    visibility: direct',
      '    capability: { generation: gemini, tools: none }',
      '',
    ].join('\n'));
    expect(() => validateConfig(agy)).toThrow(/gemini-generate-content-v1/);

    const crossed = write([
      'version: 1',
      'participants: { p: { transport: mock } }',
      'roles: { deliberators: [p], decider: p, summarizer: p, verifier: p }',
      'connections:',
      '  gx:',
      '    endpoint: https://api.openai.com',
      '    wire_protocol: responses',
      '    route_profile: openai-responses-v1',
      '    visibility: direct',
      '    capability: { generation: gemini, tools: none }',
      '',
    ].join('\n'));
    expect(() => validateConfig(crossed)).toThrow(/openai-responses-v1/);

    const verified = write([
      'version: 1',
      'participants: { p: { transport: mock } }',
      'roles: { deliberators: [p], decider: p, summarizer: p, verifier: p }',
      'connections:',
      '  gx:',
      '    endpoint: https://generativelanguage.googleapis.com',
      '    wire_protocol: gemini',
      '    route_profile: gemini-generate-content-v1',
      '    visibility: direct',
      '    capability: { generation: gemini, tools: none }',
      '    quota_pool: { pool_state: verified }',
      '',
    ].join('\n'));
    expect(() => validateConfig(verified)).toThrow(/UAA-L08/);
  });
});

describe('gemini-generate factory', () => {
  it('is no_auth without a usable credential and does not call the network', async () => {
    let called = false;
    const provider = createProvider('p', { transport: 'gemini-generate', connection: 'gx', model: 'gemini-3.8-flash' }, undefined, ctx(undefined, 'unknown'));
    expect(provider.transport).toBe('gemini-generate');
    expect(provider.toolPolicy).toBe('disabled');
    expect(isAdmissibleProvider(provider).verified).toBe(true);
    expect(provider.restrictedReadBinding?.()).toBeUndefined();
    const status = await provider.checkAvailability();
    expect(status).toMatchObject({ available: false, reason: 'no_auth' });
    expect(called).toBe(false);
  });

  it('still rejects gateway on the gemini profile when auth is configured', () => {
    expect(() => createProvider('g', { transport: 'gateway', connection: 'gx', model: 'm' }, undefined, ctx(apiKeyRecord())))
      .toThrow(/only the chat wire protocol/);
  });

  it('refuses a model id that would write its own path', () => {
    let called = false;
    const fetchFn = (async () => { called = true; return sse([]); }) as typeof fetch;
    expect(() => new GeminiGenerateProvider({
      name: 'p', model: 'models/gemini-3.8-flash', credentialKind: 'api-key',
      auth: injector({ tokens: ['gk-test'] }), checkConnection: async () => ({ available: true }), fetchFn,
    })).toThrow(/single path segment/);
    expect(called).toBe(false);
    for (const model of ['a/b', 'a\\b', 'a..b', 'a:b']) {
      expect(() => new GeminiGenerateProvider({
        name: 'p', model, credentialKind: 'api-key',
        auth: injector({ tokens: ['gk-test'] }), checkConnection: async () => ({ available: true }), fetchFn,
      })).toThrow(/single path segment/);
    }
    expect(called).toBe(false);
  });
});

describe('gemini-generate stream', () => {
  function provider(fetchFn: typeof fetch, kind: 'api-key' | 'oauth' = 'api-key', effort?: string, auth?: AuthInjector) {
    return new GeminiGenerateProvider({
      name: 'p',
      model: 'gemini-requested',
      credentialKind: kind,
      effectiveReasoningEffort: effort,
      auth: auth ?? injector({ tokens: [kind === 'api-key' ? 'gk-test' : 'ya29.test'], project: kind === 'oauth' ? 'my-project' : undefined }),
      checkConnection: async () => ({ available: true }),
      fetchFn,
    });
  }

  it('streams streamGenerateContent, skips thoughts, and records one hop', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> });
      return sse([
        chunk({ text: PARTIAL }),
        chunk({
          text: 'visible', thought: 'secret thought', finishReason: 'STOP',
          usage: { promptTokenCount: 11, candidatesTokenCount: 7, cachedContentTokenCount: 2, thoughtsTokenCount: 3 },
          modelVersion: 'gemini-requested-001', responseId: 'resp-1',
        }),
      ]);
    }) as typeof fetch;
    const reply = await provider(fetchFn, 'api-key', 'high').chatWithReceipt(
      [{ role: 'system', content: 'extra' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'earlier' }],
      'be brief',
    );
    expect(reply.text).toBe(`${PARTIAL}visible`);
    expect(reply.text).not.toContain('secret thought');
    expect(reply.receipt).toMatchObject({
      requestedModel: 'gemini-requested',
      reportedModel: 'gemini-requested-001',
      responseId: 'resp-1',
      source: 'direct',
      attempts: 1,
      usage: { input: 11, output: 7, cached: 2, reasoning: 3, basis: 'reported' },
    });
    expect(reply.receipt.hops).toEqual([
      { usage: { input: 11, output: 7, cached: 2, reasoning: 3, basis: 'reported' } },
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toContain(`${GEMINI_ORIGIN}/v1beta/models/gemini-requested:streamGenerateContent`);
    expect(seen[0].url).toContain('alt=sse');
    expect(seen[0].url).toContain('key=gk-test');
    expect(seen[0].url).not.toContain('v1internal');
    expect(seen[0].url).not.toContain(':generateContent');
    expect(seen[0].headers.authorization).toBeUndefined();
    expect(seen[0].headers['x-goog-user-project']).toBeUndefined();
    expect(seen[0].headers['x-goog-api-key']).toBeUndefined();
    const body = seen[0].body;
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'be brief' }, { text: 'extra' }] });
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'earlier' }] },
    ]);
    expect(body.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: 'high' } });
    expect(body.continuationToken).toBeUndefined();
    for (const key of FORBIDDEN_BODY_KEYS) expect(JSON.stringify(body)).not.toContain(`"${key}"`);
  });

  it('puts an oauth token in Bearer and the project header, not the query', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return sse([chunk({ text: 'ok', finishReason: 'STOP', modelVersion: '' })]);
    }) as typeof fetch;
    const reply = await provider(fetchFn, 'oauth').chatWithReceipt([{ role: 'user', content: 'q' }]);
    expect(reply.text).toBe('ok');
    expect(reply.receipt.reportedModel).toBeNull();
    expect(seen[0].headers.authorization).toBe('Bearer ya29.test');
    expect(seen[0].headers['x-goog-user-project']).toBe('my-project');
    expect(seen[0].url).not.toContain('key=');
    expect(seen[0].url).not.toContain('ya29.test');
  });

  it('continues on CONTINUATION without copying hop text into contents, and sums only complete fields', async () => {
    const bodies: Record<string, unknown>[] = [];
    const responses = [
      sse([chunk({
        text: 'AA', thought: 'think', finishReason: 'CONTINUATION', continuationToken: 'tok-1',
        usage: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 8 },
        modelVersion: 'gemini-v1',
      })]),
      sse([chunk({
        text: 'BB', finishReason: 'STOP',
        usage: { promptTokenCount: 20, candidatesTokenCount: 5 },
        modelVersion: 'gemini-v1', responseId: 'resp-2',
      })]),
    ];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return responses.shift()!;
    }) as typeof fetch;
    const reply = await provider(fetchFn).chatWithReceipt([{ role: 'user', content: 'q' }], 'sys');
    expect(reply.text).toBe('AABB');
    expect(reply.text).not.toContain('think');
    expect(bodies).toHaveLength(2);
    expect(bodies[1].contents).toEqual(bodies[0].contents);
    expect(bodies[1].systemInstruction).toEqual(bodies[0].systemInstruction);
    expect(bodies[1].continuationToken).toBe('tok-1');
    expect(JSON.stringify(bodies[1].contents)).not.toContain('AA');
    expect(reply.receipt.hops).toEqual([
      { usage: { input: 10, output: 4, reasoning: 8, basis: 'reported' } },
      { usage: { input: 20, output: 5, basis: 'reported' } },
    ]);
    expect(reply.receipt.usage).toEqual({ input: 30, output: 9, basis: 'reported' });
    expect(reply.receipt.usage.cached).toBeUndefined();
    expect(reply.receipt.usage.reasoning).toBeUndefined();
    expect(reply.receipt.reportedModel).toBe('gemini-v1');
    expect(reply.receipt.responseId).toBe('resp-2');
    expect(reply.receipt.source).toBe('direct');
  });

  it('treats an empty thinking hop as progress and still requires a final STOP', async () => {
    const responses = [
      sse([chunk({ text: '', finishReason: 'CONTINUATION', continuationToken: 'tok-think', usage: { promptTokenCount: 3, thoughtsTokenCount: 9, candidatesTokenCount: 0 } })]),
      sse([chunk({ text: 'answer', finishReason: 'STOP', usage: { promptTokenCount: 4, candidatesTokenCount: 1 } })]),
    ];
    const fetchFn = (async () => responses.shift()!) as typeof fetch;
    const reply = await provider(fetchFn).chatWithReceipt([{ role: 'user', content: 'q' }]);
    expect(reply.text).toBe('answer');
    expect(reply.receipt.hops).toHaveLength(2);
  });

  it('does not return text when the final hop is MAX_TOKENS, OTHER, or a content filter', async () => {
    const cases: Array<{ finish: string; name: string }> = [
      { finish: 'MAX_TOKENS', name: 'token_limit' },
      { finish: 'OTHER', name: 'OTHER' },
      { finish: 'SAFETY', name: 'content_filter' },
      { finish: 'RECITATION', name: 'content_filter' },
    ];
    for (const item of cases) {
      const responses = [
        sse([chunk({ text: PARTIAL, finishReason: 'CONTINUATION', continuationToken: `tok-${item.finish}`, usage: { promptTokenCount: 2, candidatesTokenCount: 1 } })]),
        sse([chunk({ text: 'MORE_SECRET', finishReason: item.finish, usage: { promptTokenCount: 3 } })]),
      ];
      const err = await provider((async () => responses.shift()!) as typeof fetch)
        .chatWithReceipt([{ role: 'user', content: 'q' }])
        .then(() => null, (e: unknown) => e);
      expect(JSON.stringify(err), item.finish).not.toContain(PARTIAL);
      expect(JSON.stringify(err), item.finish).not.toContain('MORE_SECRET');
      expect((err as Error).message, item.finish).not.toContain(PARTIAL);
      if (item.finish === 'OTHER') {
        expect(err).toBeInstanceOf(GeminiCallError);
        expect((err as GeminiCallError).code).toBe('OTHER');
      } else {
        expect(err).toBeInstanceOf(IncompleteGenerationError);
        expect((err as IncompleteGenerationError).kind).toBe(item.name === 'token_limit' ? 'token_limit' : 'content_filter');
      }
      const receipt = (err as { receipt?: { hops?: unknown[]; usage: { input?: number; output?: number; basis: string } } }).receipt;
      expect(receipt?.hops).toHaveLength(2);
      expect(receipt?.usage.input).toBe(5);
      expect(receipt?.usage.output).toBeUndefined();
      expect(receipt?.usage.basis).toBe('reported');
    }
  });

  it('fails a prompt block and a tool-only completion without the blocked text', async () => {
    const blocked = await provider((async () => sse([data({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, leaked: PARTIAL })])) as typeof fetch)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(blocked).toBeInstanceOf(IncompleteGenerationError);
    expect((blocked as IncompleteGenerationError).kind).toBe('content_filter');
    expect(JSON.stringify(blocked)).not.toContain(PARTIAL);

    const tool = await provider((async () => sse([chunk({ functionCall: true, finishReason: 'STOP' })])) as typeof fetch)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect((tool as GeminiCallError).code).toBe('NO_OUTPUT');
    expect(JSON.stringify(tool)).not.toContain('SECRET_ARGS');

    const empty = await provider((async () => sse([chunk({ text: '   ', finishReason: 'STOP' })])) as typeof fetch)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect((empty as GeminiCallError).code).toBe('NO_OUTPUT');
  });

  it('does not resend when the stream dies before the first continuation token', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return sse([chunk({ text: PARTIAL })]);
    }) as typeof fetch;
    const err = await provider(fetchFn).chatWithReceipt([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(calls).toBe(1);
    expect((err as GeminiCallError).code).toBe('INCOMPLETE');
    expect(JSON.stringify(err)).not.toContain(PARTIAL);
  });

  it('resumes once from the last token and drops the unconfirmed increment', async () => {
    const bodies: Record<string, unknown>[] = [];
    const responses = [
      sse([
        chunk({ text: 'AA' }),
        chunk({ text: 'BB', continuationToken: 'tok-check' }),
        chunk({ text: 'CC' }),
      ]),
      sse([chunk({ text: 'DD', finishReason: 'STOP', usage: { promptTokenCount: 6, candidatesTokenCount: 2 } })]),
    ];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return responses.shift()!;
    }) as typeof fetch;
    const reply = await provider(fetchFn).chatWithReceipt([{ role: 'user', content: 'q' }]);
    expect(reply.text).toBe('AABBDD');
    expect(reply.text).not.toContain('CC');
    expect(bodies[1].continuationToken).toBe('tok-check');
    expect(JSON.stringify(bodies[1].contents)).not.toContain('AA');
  });

  it('fails the whole call when the resumed hop also dies, and does not return earlier text', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      if (calls === 1) return sse([chunk({ text: PARTIAL, continuationToken: 'tok-1' })]);
      return sse([chunk({ text: 'SECOND_PARTIAL' })]);
    }) as typeof fetch;
    const err = await provider(fetchFn).chatWithReceipt([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(calls).toBe(2);
    expect((err as GeminiCallError).code).toBe('INCOMPLETE');
    expect(JSON.stringify(err)).not.toContain(PARTIAL);
    expect(JSON.stringify(err)).not.toContain('SECOND_PARTIAL');
  });

  it('retries a 401 once and does not retry 403 or echo an error body', async () => {
    let oauthCalls = 0;
    const auth = injector({ tokens: ['ya29.a', 'ya29.b'], project: 'my-project' });
    const oauthFetch = (async () => {
      oauthCalls += 1;
      if (oauthCalls === 1) return new Response(JSON.stringify({ error: { message: 'SECRET_BODY' } }), { status: 401 });
      return sse([chunk({ text: 'after refresh', finishReason: 'STOP' })]);
    }) as typeof fetch;
    const reply = await provider(oauthFetch, 'oauth', undefined, auth).chatWithReceipt([{ role: 'user', content: 'q' }]);
    expect(reply.text).toBe('after refresh');
    expect(reply.receipt.attempts).toBe(2);
    expect(auth.refreshes).toBe(1);

    let keyCalls = 0;
    const keyAuth = injector({
      tokens: ['gk-test'],
      refresh: () => { throw new AuthError('UPSTREAM_AUTH_REJECTED', 'upstream rejected the api key SECRET_BODY'); },
    });
    const keyFetch = (async () => {
      keyCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'SECRET_BODY' } }), { status: 401 });
    }) as typeof fetch;
    const rejected = await provider(keyFetch, 'api-key', undefined, keyAuth)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect((rejected as GeminiCallError).code).toBe('UPSTREAM_AUTH_REJECTED');
    expect(keyCalls).toBe(1);
    expect(JSON.stringify(rejected)).not.toContain('SECRET_BODY');

    let forbidden = 0;
    const forbiddenAuth = injector({ tokens: ['ya29.a'], project: 'my-project' });
    const forbiddenFetch = (async () => {
      forbidden += 1;
      return new Response(JSON.stringify({ error: { message: 'SECRET_BODY' } }), { status: 403 });
    }) as typeof fetch;
    const denied = await provider(forbiddenFetch, 'oauth', undefined, forbiddenAuth)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect((denied as GeminiCallError).code).toBe('UPSTREAM_AUTH_REJECTED');
    expect((denied as GeminiCallError).status).toBe(403);
    expect(forbidden).toBe(1);
    expect(forbiddenAuth.refreshes).toBe(0);
    expect(JSON.stringify(denied)).not.toContain('SECRET_BODY');

    const upstream = await provider((async () => new Response(JSON.stringify({ error: { message: 'SECRET_BODY' } }), { status: 500 })) as typeof fetch)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(upstream).toMatchObject({ code: 'UPSTREAM_ERROR', status: 500 });
    expect((upstream as Error).message).toBe('gemini-generate upstream error: HTTP 500');
    expect(JSON.stringify(upstream)).not.toContain('SECRET_BODY');
    expect((upstream as Error).message).not.toContain('SECRET_BODY');
  });

  it('puts HTTP 429, Gemini code, and status on the error, and drops error.message', async () => {
    const token = 'sk-test-secret-token-value';
    const fetchFn = (async () => new Response(JSON.stringify({
      error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `echo ${token}` },
    }), { status: 429, headers: { 'Retry-After': '17' } })) as typeof fetch;
    const err = await provider(fetchFn)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(GeminiCallError);
    const error = err as GeminiCallError;
    expect(error.code).toBe('UPSTREAM_ERROR');
    expect(error.status).toBe(429);
    expect(error.upstreamCode).toBe('RESOURCE_EXHAUSTED');
    expect(error.retryHeaders).toEqual({ 'retry-after': '17' });
    expect(error.message).toBe('gemini-generate upstream error: HTTP 429 (code=429, status=RESOURCE_EXHAUSTED, retry_after=17)');
    expect(error.message).toContain('HTTP 429');
    expect(error.message).toContain('RESOURCE_EXHAUSTED');
    expect(error.message).toContain('code=429');
    expect(error.message).not.toContain(token);
    expect(error.message).not.toContain('sk-');
    expect(error.message).not.toContain('echo');
    expect(JSON.stringify(error)).not.toContain(token);
  });

  it('reports only the HTTP status when the Gemini error body is not JSON', async () => {
    const fetchFn = (async () => new Response('plain failure sk-secret-token', { status: 500 })) as typeof fetch;
    const err = await provider(fetchFn)
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(GeminiCallError);
    const error = err as GeminiCallError;
    expect(error.code).toBe('UPSTREAM_ERROR');
    expect(error.status).toBe(500);
    expect(error.message).toBe('gemini-generate upstream error: HTTP 500');
    expect(error.message).not.toContain('plain');
    expect(error.message).not.toContain('sk-');
  });

  it('keeps the thinkingLevel note on a 400', async () => {
    const fetchFn = (async () => new Response(JSON.stringify({
      error: { code: 400, status: 'INVALID_ARGUMENT', message: 'bad level' },
    }), { status: 400 })) as typeof fetch;
    const err = await provider(fetchFn, 'api-key', 'high')
      .chatWithReceipt([{ role: 'user', content: 'q' }])
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(GeminiCallError);
    const error = err as GeminiCallError;
    expect(error.code).toBe('UPSTREAM_ERROR');
    expect(error.status).toBe(400);
    expect(error.message).toBe(
      'gemini-generate upstream error: HTTP 400 (code=400, status=INVALID_ARGUMENT)' +
      ' [witan note: thinkingLevel "high" was sent with this request; ' +
      'a strict endpoint may have rejected it. The request was not retried without it.]',
    );
    expect(error.message).not.toContain('bad level');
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

  it('isolates concurrent receipt attempts including an auth replay', async () => {
    let release!: (response: Response) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let sends = 0;
    const p = provider(async () => {
      if (++sends === 1) {
        started();
        return new Promise<Response>((resolve) => { release = resolve; });
      }
      return sse([chunk({ text: 'ok', finishReason: 'STOP' })]);
    });
    const first = p.chatWithReceipt([{ role: 'user', content: 'first' }]);
    await ready;
    const second = await p.chatWithReceipt([{ role: 'user', content: 'second' }]);
    release(new Response(null, { status: 401 }));
    expect((await first).receipt.attempts).toBe(2);
    expect(second.receipt.attempts).toBe(1);
    expect(sends).toBe(3);
  });

  it('labels a refused connection local-unreachable', async () => {
    const err = await provider((async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }) as typeof fetch).chatWithReceipt([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'LOCAL_UNREACHABLE' });
    expect((err as Error).message).toBe('gemini-generate local-unreachable');
    expect((err as Error).message).not.toContain('upstream_error');
    expect(JSON.stringify(err)).not.toContain('ECONNREFUSED');
    expect(JSON.stringify(err)).not.toContain('gk-test');
  });

  it('keeps a missing finishReason from being treated as OTHER', async () => {
    const err = await provider((async () => sse([
      chunk({ text: 'hello', usage: { promptTokenCount: 1, candidatesTokenCount: 1 } }),
    ])) as typeof fetch).chatWithReceipt([{ role: 'user', content: 'q' }]).then(() => null, (e: unknown) => e);
    expect((err as GeminiCallError).code).toBe('INCOMPLETE');
    expect((err as Error).message).not.toContain('OTHER');
    expect(JSON.stringify(err)).not.toContain('hello');
  });
});
