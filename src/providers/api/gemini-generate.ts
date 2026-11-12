/**
 * Official Gemini API transport (streamGenerateContent).
 *
 * One origin, https://generativelanguage.googleapis.com. The model id is
 * a single path segment under /v1beta/models/{model}:streamGenerateContent
 * with alt=sse. An API key travels only in the key query parameter. An
 * OAuth access token is Bearer, and x-goog-user-project is the credential's
 * account id when the user stored a Cloud project. No Vertex host, no
 * v1internal path, no borrowed gemini-cli client id.
 *
 * Only a final STOP with non-thought text is an answer. CONTINUATION
 * starts another hop with the same body plus continuationToken; hop text
 * is not copied into contents. MAX_TOKENS, OTHER, and safety stops fail
 * closed and do not return the text already seen. A refused connection
 * is local-unreachable.
 */
import type { AuthInjector } from '../../gateway/forwarder.js';
import type { AuthLease } from '../../auth/token-manager.js';
import { AuthError } from '../../auth/errors.js';
import { currentSignal, throwIfAborted } from '../../utils/cancellation.js';
import { CallTimeoutError, DEFAULT_CALL_TIMEOUT_MS } from '../deadline.js';
import type {
  AIProvider, ChatMessage, ProviderCallOptions, ProviderReceipt, ProviderReply, ProviderStatus, ReceiptHop, ReceiptUsage,
} from '../types.js';
import { assertCompleteGeneration, GenerationCallError, IncompleteGenerationError } from './stop-reason.js';
import { readUpstreamFailure, type UpstreamFailure } from './upstream-error-detail.js';

export const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
export const GEMINI_MODELS_URL = `${GEMINI_ORIGIN}/v1beta/models`;
/** Loop guard. Not a token budget and not a raised maxOutputTokens. */
export const MAX_CONTINUATION_HOPS = 32;

export const FORBIDDEN_BODY_KEYS = [
  'tools', 'toolConfig', 'tool_config', 'temperature', 'topP', 'top_p', 'topK', 'top_k',
  'maxOutputTokens', 'max_output_tokens', 'includeThoughts', 'candidateCount',
] as const;

const LOCAL_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL',
  'ETIMEDOUT', 'EPIPE', 'ENETDOWN', 'EHOSTDOWN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT', 'EPROTO', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export class GeminiCallError extends GenerationCallError {
  readonly status?: number;
  readonly retryHeaders?: UpstreamFailure['retryHeaders'];
  readonly upstreamCode?: string;

  constructor(
    code: string,
    message: string,
    extra: Partial<Omit<UpstreamFailure, 'detail'>> & { receipt?: ProviderReceipt } = {},
  ) {
    super(code, message, extra.receipt);
    this.name = 'GeminiCallError';
    this.status = extra.status;
    this.retryHeaders = extra.retryHeaders;
    this.upstreamCode = extra.upstreamCode;
  }
}

export interface GeminiGenerateProviderOptions {
  name: string;
  model: string;
  auth: AuthInjector;
  credentialKind: 'api-key' | 'oauth';
  effectiveReasoningEffort?: string;
  checkConnection: () => Promise<ProviderStatus>;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export function geminiModelSegment(model: string): string {
  if (typeof model !== 'string' || !model || model !== model.trim()) {
    throw new GeminiCallError('INCOMPLETE', 'gemini-generate model id is not a single path segment');
  }
  if (model.includes('/') || model.includes('\\') || model.includes('..') || model.includes(':')) {
    throw new GeminiCallError('INCOMPLETE', 'gemini-generate model id is not a single path segment');
  }
  return model;
}

export function geminiStreamUrl(model: string, apiKey?: string): string {
  const url = new URL(`${GEMINI_ORIGIN}/v1beta/models/${encodeURIComponent(geminiModelSegment(model))}:streamGenerateContent`);
  url.searchParams.set('alt', 'sse');
  if (apiKey !== undefined) url.searchParams.set('key', apiKey);
  return url.toString();
}

export function geminiRequestBody(
  messages: ChatMessage[],
  systemPrompt: string | undefined,
  effort: string | undefined,
  continuationToken?: string,
): Record<string, unknown> {
  const systemParts: string[] = [];
  if (systemPrompt) systemParts.push(systemPrompt);
  const contents: unknown[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content) systemParts.push(message.content);
      continue;
    }
    contents.push({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: message.content }],
    });
  }
  const body: Record<string, unknown> = { contents };
  if (systemParts.length > 0) {
    body.systemInstruction = { parts: systemParts.map((text) => ({ text })) };
  }
  if (effort !== undefined) body.generationConfig = { thinkingConfig: { thinkingLevel: effort } };
  if (continuationToken !== undefined) body.continuationToken = continuationToken;
  return body;
}

function causeCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let i = 0; i < 5 && current && typeof current === 'object'; i++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function isLocalFailure(err: unknown): boolean {
  const code = causeCode(err);
  if (code && LOCAL_CODES.has(code)) return true;
  return err instanceof TypeError && code !== 'ABORT_ERR' && code !== 'ERR_ABORTED';
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function usageFromMetadata(value: unknown): ReceiptUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { basis: 'unknown' };
  const record = value as Record<string, unknown>;
  const usage: ReceiptUsage = { basis: 'reported' };
  const input = numberField(record.promptTokenCount);
  const output = numberField(record.candidatesTokenCount);
  const cached = numberField(record.cachedContentTokenCount);
  const reasoning = numberField(record.thoughtsTokenCount);
  if (input !== undefined) usage.input = input;
  if (output !== undefined) usage.output = output;
  if (cached !== undefined) usage.cached = cached;
  if (reasoning !== undefined) usage.reasoning = reasoning;
  return usage;
}

/** Sum a field only when every hop reported it. A missing hop metadata makes the total unknown. */
export function combineHopUsage(hops: ReceiptUsage[]): ReceiptUsage {
  if (hops.length === 0 || hops.some((hop) => hop.basis !== 'reported')) return { basis: 'unknown' };
  const usage: ReceiptUsage = { basis: 'reported' };
  for (const key of ['input', 'output', 'cached', 'reasoning'] as const) {
    if (hops.every((hop) => typeof hop[key] === 'number')) {
      usage[key] = hops.reduce((sum, hop) => sum + (hop[key] as number), 0);
    }
  }
  return usage;
}

function receiptFrom(
  model: string,
  hops: ReceiptUsage[],
  reportedModel: string | null,
  responseId: string | undefined,
  attempts: number,
): ProviderReceipt {
  const receipt: ProviderReceipt = {
    requestedModel: model,
    reportedModel,
    usage: combineHopUsage(hops),
    source: 'direct',
    attempts,
    hops: hops.map((usage): ReceiptHop => ({ usage })),
  };
  if (responseId) receipt.responseId = responseId;
  return receipt;
}

function reasonToken(value: string): string {
  const trimmed = value.trim();
  return /^[A-Za-z0-9_]+$/.test(trimmed) ? trimmed.toUpperCase() : 'unrecognized';
}

interface ChunkView {
  text: string;
  functionCall: boolean;
  finishReason?: string;
  continuationToken?: string;
  usage?: ReceiptUsage;
  modelVersion?: string;
  responseId?: string;
  blockReason?: string;
  hadCandidate: boolean;
}

function chunkView(event: Record<string, unknown>): ChunkView {
  const view: ChunkView = { text: '', functionCall: false, hadCandidate: false };
  const usage = usageFromMetadata(event.usageMetadata);
  if (usage.basis === 'reported') view.usage = usage;
  if (typeof event.modelVersion === 'string' && event.modelVersion) view.modelVersion = event.modelVersion;
  if (typeof event.responseId === 'string' && event.responseId) view.responseId = event.responseId;
  const feedback = event.promptFeedback;
  if (feedback && typeof feedback === 'object' && !Array.isArray(feedback)) {
    const block = (feedback as { blockReason?: unknown }).blockReason;
    if (typeof block === 'string' && block.trim()) view.blockReason = block.trim();
  }
  const candidates = event.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return view;
  const candidate = candidates[0];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return view;
  view.hadCandidate = true;
  const typed = candidate as Record<string, unknown>;
  if (typeof typed.finishReason === 'string' && typed.finishReason.trim()) view.finishReason = reasonToken(typed.finishReason);
  if (typeof typed.continuationToken === 'string' && typed.continuationToken) view.continuationToken = typed.continuationToken;
  const content = typed.content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const parts = (content as { parts?: unknown }).parts;
    if (Array.isArray(parts)) {
      const texts: string[] = [];
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        const item = part as { text?: unknown; thought?: unknown; functionCall?: unknown; function_call?: unknown };
        if (item.functionCall !== undefined || item.function_call !== undefined) view.functionCall = true;
        if (item.thought === true) continue;
        if (typeof item.text === 'string' && item.text) texts.push(item.text);
      }
      view.text = texts.join('');
    }
  }
  return view;
}

class StreamDropped extends Error {
  constructor(readonly token: string | undefined, readonly confirmedText: string) {
    super('gemini-generate stream ended before a finishReason');
    this.name = 'StreamDropped';
  }
}

async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // The status is already known. The body is not an error message.
  }
}

/**
 * Read one hop. A continuationToken confirms the chunks seen so far.
 * Text after that token stays pending until the next token or a
 * finishReason. A stream that ends without finishReason drops the
 * pending text.
 */
async function readHop(stream: ReadableStream<Uint8Array>, signal: AbortSignal, token: string | undefined): Promise<{
  finishReason?: string;
  continuationToken?: string;
  text: string;
  functionCall: boolean;
  usage: ReceiptUsage;
  modelVersion?: string;
  responseId?: string;
  blockReason?: string;
  hadCandidate: boolean;
}> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let data: string[] = [];
  let confirmed = '';
  let pending = '';
  let seenToken: string | undefined;
  let functionCall = false;
  let usage: ReceiptUsage = { basis: 'unknown' };
  let modelVersion: string | undefined;
  let responseId: string | undefined;
  let blockReason: string | undefined;
  let hadCandidate = false;
  const onAbort = (): void => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });

  const apply = (raw: string): { done: boolean; finishReason?: string; text?: string } => {
    if (raw === '[DONE]') return { done: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new GeminiCallError('INCOMPLETE', 'gemini-generate stream ended before a finishReason');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new GeminiCallError('INCOMPLETE', 'gemini-generate stream ended before a finishReason');
    }
    const view = chunkView(parsed as Record<string, unknown>);
    if (view.usage) usage = view.usage;
    if (view.modelVersion) modelVersion = view.modelVersion;
    if (view.responseId) responseId = view.responseId;
    if (view.blockReason) blockReason = view.blockReason;
    if (view.hadCandidate) hadCandidate = true;
    if (view.functionCall) functionCall = true;
    if (view.continuationToken) seenToken = view.continuationToken;
    if (view.finishReason) {
      pending += view.text;
      return { done: true, finishReason: view.finishReason, text: confirmed + pending };
    }
    if (view.continuationToken) {
      confirmed += pending + view.text;
      pending = '';
      return { done: false };
    }
    pending += view.text;
    return { done: false };
  };

  const take = (): { done: boolean; finishReason?: string; text?: string } | undefined => {
    const raw = data.join('\n');
    data = [];
    if (raw === '') return undefined;
    return apply(raw);
  };

  try {
    for (;;) {
      throwIfAborted(signal);
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (err) {
        throwIfAborted(signal);
        if (isLocalFailure(err) || err instanceof TypeError) throw new StreamDropped(seenToken ?? token, confirmed);
        throw err;
      }
      if (next.done) break;
      buf += decoder.decode(next.value, { stream: true });
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        let line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          const event = take();
          if (event?.done) {
            await reader.cancel().catch(() => {});
            return {
              finishReason: event.finishReason,
              continuationToken: seenToken,
              text: event.text ?? '',
              functionCall,
              usage,
              modelVersion,
              responseId,
              blockReason,
              hadCandidate,
            };
          }
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('data:')) data.push(line.slice('data:'.length).trimStart());
      }
    }
    if (data.length > 0) {
      const event = take();
      if (event?.done) {
        return {
          finishReason: event.finishReason,
          continuationToken: seenToken,
          text: event.text ?? '',
          functionCall,
          usage,
          modelVersion,
          responseId,
          blockReason,
          hadCandidate,
        };
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  if (blockReason && !hadCandidate) {
    return {
      finishReason: undefined,
      continuationToken: seenToken,
      text: '',
      functionCall,
      usage,
      modelVersion,
      responseId,
      blockReason,
      hadCandidate,
    };
  }
  throw new StreamDropped(seenToken ?? token, confirmed);
}

function authRejected(err: unknown): boolean {
  return err instanceof AuthError && (
    err.code === 'UPSTREAM_AUTH_REJECTED'
    || err.code === 'AUTH_RELOGIN_REQUIRED'
    || err.code === 'AUTH_REFRESH_UNCERTAIN'
    || err.code === 'AUTH_CONFIG_INVALID'
    || err.code === 'AUTH_TEMPORARY'
  );
}

export class GeminiGenerateProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'gemini-generate';
  readonly toolPolicy = 'disabled' as const;
  readonly model: string;
  private readonly auth: AuthInjector;
  private readonly credentialKind: 'api-key' | 'oauth';
  private readonly effectiveReasoningEffort?: string;
  private readonly checkConnection: () => Promise<ProviderStatus>;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private attempts = 0;

  constructor(opts: GeminiGenerateProviderOptions) {
    this.name = opts.name;
    this.model = opts.model;
    geminiModelSegment(opts.model);
    this.auth = opts.auth;
    this.credentialKind = opts.credentialKind;
    this.effectiveReasoningEffort = opts.effectiveReasoningEffort;
    this.checkConnection = opts.checkConnection;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
  }

  async chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string> {
    return (await this.chatWithReceipt(messages, systemPrompt, options)).text;
  }

  async chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply> {
    const caller = currentSignal(options?.signal);
    throwIfAborted(caller);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new CallTimeoutError(this.timeoutMs)), this.timeoutMs);
    const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
    this.attempts = 0;
    let token: string | undefined;
    let resumed = false;
    const committed: string[] = [];
    const hops: ReceiptUsage[] = [];
    let reportedModel: string | null = null;
    let responseId: string | undefined;
    const receiptNow = (): ProviderReceipt => receiptFrom(this.model, hops, reportedModel, responseId, this.attempts);
    try {
      for (;;) {
        if (hops.length >= MAX_CONTINUATION_HOPS) {
          throw new GeminiCallError('CONTINUATION', 'gemini-generate continuation did not finish', { receipt: receiptNow() });
        }
        const body = geminiRequestBody(messages, systemPrompt, this.effectiveReasoningEffort, token);
        let res: Response;
        try {
          res = await this.post(JSON.stringify(body), signal);
        } catch (err) {
          if (err instanceof GeminiCallError || err instanceof IncompleteGenerationError) throw err;
          if (isLocalFailure(err)) {
            throw new GeminiCallError('LOCAL_UNREACHABLE', 'gemini-generate local-unreachable', { receipt: hops.length ? receiptNow() : undefined });
          }
          throw err;
        }
        if (!res.body) {
          throw new GeminiCallError('INCOMPLETE', 'gemini-generate stream ended before a finishReason', { receipt: receiptNow() });
        }
        let hop: Awaited<ReturnType<typeof readHop>>;
        try {
          hop = await readHop(res.body, signal, token);
        } catch (err) {
          if (err instanceof StreamDropped) {
            if (err.token && !resumed) {
              resumed = true;
              token = err.token;
              if (err.confirmedText) committed.push(err.confirmedText);
              continue;
            }
            throw new GeminiCallError('INCOMPLETE', 'gemini-generate stream ended before a finishReason', { receipt: receiptNow() });
          }
          if (err instanceof GeminiCallError && !err.receipt) {
            throw new GeminiCallError(err.code, err.message, { status: err.status, receipt: receiptNow() });
          }
          throw err;
        }
        hops.push(hop.usage);
        if (hop.modelVersion) reportedModel = hop.modelVersion;
        if (hop.responseId) responseId = hop.responseId;
        const receipt = receiptNow();
        if (hop.blockReason && !hop.finishReason) {
          throw new IncompleteGenerationError(this.transport, 'content_filter', hop.blockReason, receipt);
        }
        const reason = hop.finishReason ?? '';
        if (reason === 'CONTINUATION') {
          if (!hop.continuationToken) {
            throw new GeminiCallError('CONTINUATION', 'gemini-generate continuation did not finish', { receipt });
          }
          token = hop.continuationToken;
          resumed = false;
          if (hop.text) committed.push(hop.text);
          continue;
        }
        if (reason === 'OTHER') {
          throw new GeminiCallError('OTHER', 'gemini-generate finishReason OTHER', { receipt });
        }
        if (reason === 'STOP') {
          if (hop.text) committed.push(hop.text);
          const text = committed.join('');
          if (hop.functionCall && !text.trim()) {
            throw new GeminiCallError('NO_OUTPUT', 'gemini-generate response had no text answer', { receipt });
          }
          if (!text.trim()) {
            throw new GeminiCallError('NO_OUTPUT', 'gemini-generate response had no text answer', { receipt });
          }
          return { text, receipt };
        }
        assertCompleteGeneration(this.transport, reason, receipt);
        throw new GeminiCallError('INCOMPLETE', `gemini-generate finishReason ${reason || 'missing'}`, { receipt });
      }
    } catch (err) {
      if (caller?.aborted) throw err;
      if (deadline.signal.aborted && !(err instanceof CallTimeoutError)) throw new CallTimeoutError(this.timeoutMs);
      if (err instanceof GeminiCallError || err instanceof IncompleteGenerationError || err instanceof GenerationCallError || err instanceof CallTimeoutError) throw err;
      if (authRejected(err)) {
        throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: 401, receipt: hops.length ? receiptNow() : undefined });
      }
      if (isLocalFailure(err)) {
        throw new GeminiCallError('LOCAL_UNREACHABLE', 'gemini-generate local-unreachable', { receipt: hops.length ? receiptNow() : undefined });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus> {
    const signal = currentSignal(options?.signal);
    throwIfAborted(signal);
    const status = await this.checkConnection();
    if (!status.available) return status;
    try {
      const lease = await this.auth.acquire(signal ?? AbortSignal.timeout(this.timeoutMs));
      const { url, headers } = this.authorized(GEMINI_MODELS_URL, lease, true);
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(this.timeoutMs),
      });
      await cancelBody(res);
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        return { available: false, reason: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
      }
      if (!res.ok) return { available: false, reason: 'error', detail: `models list HTTP ${res.status}` };
      return { available: true, detail: 'endpoint reachable, model list ok (generation quota not verified)' };
    } catch (err) {
      throwIfAborted(signal);
      if (isLocalFailure(err)) {
        return { available: false, reason: 'local-unreachable', detail: 'local-unreachable: local service unreachable' };
      }
      return { available: false, reason: 'error', detail: 'models list failed' };
    }
  }

  private authorized(base: string, lease: AuthLease, listing: boolean): { url: string; headers: Record<string, string> } {
    const headers: Record<string, string> = {
      accept: listing ? 'application/json' : 'text/event-stream',
    };
    if (!listing) headers['content-type'] = 'application/json';
    lease.apply(headers);
    delete headers['chatgpt-account-id'];
    const authorization = headers.authorization ?? '';
    const secret = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
    delete headers.authorization;
    if (this.credentialKind === 'api-key') {
      delete headers['x-goog-user-project'];
      if (!secret) throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: 401 });
      const url = new URL(base);
      url.searchParams.set('key', secret);
      if (!listing) url.searchParams.set('alt', 'sse');
      return { url: url.toString(), headers };
    }
    if (!secret) throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: 401 });
    headers.authorization = `Bearer ${secret}`;
    const url = new URL(base);
    if (!listing) url.searchParams.set('alt', 'sse');
    return { url: url.toString(), headers };
  }

  private async post(body: string, signal: AbortSignal): Promise<Response> {
    const send = async (lease: AuthLease): Promise<Response> => {
      const { url, headers } = this.authorized(geminiStreamUrl(this.model), lease, false);
      this.attempts += 1;
      return this.fetchFn(url, { method: 'POST', headers, body, redirect: 'error', signal });
    };
    const first = await this.auth.acquire(signal);
    let res = await send(first);
    if (res.status === 401) {
      await cancelBody(res);
      let next: AuthLease;
      try {
        next = await this.auth.afterUnauthorized(first, signal);
      } catch (err) {
        if (authRejected(err)) {
          throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: 401 });
        }
        throw err;
      }
      res = await send(next);
    }
    if (res.status === 401 || res.status === 403) {
      await cancelBody(res);
      throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: res.status });
    }
    if (res.status >= 400) {
      const { detail, ...failure } = await readUpstreamFailure(res, signal);
      const error = new GeminiCallError('UPSTREAM_ERROR', `gemini-generate upstream error: ${detail}`, failure);
      if (res.status === 400 && this.effectiveReasoningEffort !== undefined) {
        error.message +=
          ` [witan note: thinkingLevel "${this.effectiveReasoningEffort}" was sent with this request; ` +
          'a strict endpoint may have rejected it. The request was not retried without it.]';
      }
      throw error;
    }
    return res;
  }
}
