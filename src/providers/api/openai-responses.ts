/**
 * Official OpenAI Responses transport.
 *
 * One POST to https://api.openai.com/v1/responses for both a Sign in
 * with ChatGPT access token and an API key. The body is stream:true and
 * store:false. Only a response.completed event with output text is an
 * answer. Incomplete, failed, and a stream that ends early fail closed
 * and do not return partial text. A refused connection is
 * local-unreachable, not an upstream error. Deliberators send no tools.
 */
import type { AuthInjector } from '../../gateway/forwarder.js';
import type { AuthLease } from '../../auth/token-manager.js';
import { AuthError } from '../../auth/errors.js';
import { SIWC_DIRECT_SCOPE } from '../../auth/siwc-token.js';
import { currentSignal, throwIfAborted } from '../../utils/cancellation.js';
import { CallTimeoutError, DEFAULT_CALL_TIMEOUT_MS } from '../deadline.js';
import type {
  AIProvider, ChatMessage, ProviderCallOptions, ProviderReceipt, ProviderReply, ProviderStatus, ReceiptUsage,
} from '../types.js';
import { GenerationCallError, IncompleteGenerationError } from './stop-reason.js';
import { readUpstreamFailure, type UpstreamFailure } from './upstream-error-detail.js';

export const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
export const OPENAI_MODELS_URL = 'https://api.openai.com/v1/models';

export const FORBIDDEN_BODY_KEYS = [
  'tools', 'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata',
  'moderation', 'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier',
  'temperature', 'top_logprobs', 'top_p', 'truncation', 'user', 'previous_response_id',
  'reasoning_effort',
] as const;

export type ResponsesFailureCode =
  | 'LOCAL_UNREACHABLE'
  | 'UPSTREAM_AUTH_REJECTED'
  | 'UPSTREAM_ERROR'
  | 'INCOMPLETE'
  | 'FAILED'
  | 'NO_OUTPUT';

export class ResponsesCallError extends GenerationCallError {
  readonly code: ResponsesFailureCode;
  readonly status?: number;
  readonly retryHeaders?: UpstreamFailure['retryHeaders'];
  readonly attempts?: number;
  readonly upstreamCode?: string;

  constructor(
    code: ResponsesFailureCode,
    message: string,
    extra: Partial<Omit<UpstreamFailure, 'detail'>> & { attempts?: number; receipt?: ProviderReceipt } = {},
  ) {
    super(code, message, extra.receipt);
    this.name = 'ResponsesCallError';
    this.code = code;
    this.status = extra.status;
    this.retryHeaders = extra.retryHeaders;
    this.attempts = extra.attempts;
    this.upstreamCode = extra.upstreamCode;
  }
}

export interface OpenAIResponsesProviderOptions {
  name: string;
  model: string;
  auth: AuthInjector;
  credentialKind: 'api-key' | 'oauth';
  effectiveReasoningEffort?: string;
  checkConnection: () => Promise<ProviderStatus>;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const LOCAL_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL',
  'ETIMEDOUT', 'EPIPE', 'ENETDOWN', 'EHOSTDOWN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT', 'EPROTO', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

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

function bearerToken(headers: Record<string, string>): string {
  const value = headers.authorization ?? '';
  return value.startsWith('Bearer ') ? value.slice('Bearer '.length) : '';
}

/** OAuth access tokens must carry the direct-use scope. API keys are not JWTs. */
export function assertDirectUseScope(token: string): void {
  const parts = token.split('.');
  if (parts.length !== 3) throw new ResponsesCallError('UPSTREAM_AUTH_REJECTED', 'openai-responses access token is missing chatgpt.tokens.use.direct');
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new ResponsesCallError('UPSTREAM_AUTH_REJECTED', 'openai-responses access token is missing chatgpt.tokens.use.direct');
  }
  const scope = (payload as { scope?: unknown }).scope;
  const scopes = typeof scope === 'string' ? scope.split(/\s+/) : [];
  if (!scopes.includes(SIWC_DIRECT_SCOPE)) {
    throw new ResponsesCallError('UPSTREAM_AUTH_REJECTED', 'openai-responses access token is missing chatgpt.tokens.use.direct');
  }
}

export function responsesRequestBody(
  model: string,
  messages: ChatMessage[],
  systemPrompt: string | undefined,
  effort: string | undefined,
): Record<string, unknown> {
  const instructionParts: string[] = [];
  if (systemPrompt) instructionParts.push(systemPrompt);
  const input: unknown[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content) instructionParts.push(message.content);
      continue;
    }
    if (message.role === 'assistant') {
      input.push({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: message.content }],
      });
      continue;
    }
    input.push({ role: 'user', content: message.content });
  }
  const body: Record<string, unknown> = {
    model,
    input,
    store: false,
    stream: true,
  };
  if (instructionParts.length > 0) body.instructions = instructionParts.join('\n\n');
  if (effort !== undefined) body.reasoning = { effort };
  return body;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function receiptFrom(model: string, response: Record<string, unknown>, attempts: number): ProviderReceipt {
  const usageObj = response.usage;
  const hasUsage = usageObj !== null && typeof usageObj === 'object' && !Array.isArray(usageObj);
  const usageRecord = hasUsage ? usageObj as Record<string, unknown> : undefined;
  const inputDetails = usageRecord?.input_tokens_details;
  const outputDetails = usageRecord?.output_tokens_details;
  const usage: ReceiptUsage = { basis: hasUsage ? 'reported' : 'unknown' };
  const input = numberField(usageRecord?.input_tokens);
  const output = numberField(usageRecord?.output_tokens);
  const cached = numberField((inputDetails as { cached_tokens?: unknown } | undefined)?.cached_tokens);
  const reasoning = numberField((outputDetails as { reasoning_tokens?: unknown } | undefined)?.reasoning_tokens);
  if (input !== undefined) usage.input = input;
  if (output !== undefined) usage.output = output;
  if (cached !== undefined) usage.cached = cached;
  if (reasoning !== undefined) usage.reasoning = reasoning;
  const reported = response.model;
  const id = response.id;
  return {
    requestedModel: model,
    reportedModel: typeof reported === 'string' && reported ? reported : null,
    usage,
    ...(typeof id === 'string' && id ? { responseId: id } : {}),
    source: 'direct',
    attempts,
  };
}

/**
 * Text on the completed response. The top-level output_text string wins.
 * If that field is absent, output_text parts of the completed output are
 * the same completed object, not streamed deltas. Deltas are never read.
 */
export function completedOutputText(response: Record<string, unknown>): string | undefined {
  if (typeof response.output_text === 'string') return response.output_text;
  const output = response.output;
  if (!Array.isArray(output)) return undefined;
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const typed = part as { type?: unknown; text?: unknown };
      if (typed.type === 'output_text' && typeof typed.text === 'string') parts.push(typed.text);
    }
  }
  return parts.length > 0 ? parts.join('') : undefined;
}

function responseOf(event: Record<string, unknown>): Record<string, unknown> {
  const response = event.response;
  if (response && typeof response === 'object' && !Array.isArray(response)) return response as Record<string, unknown>;
  return event;
}

async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // The status is already known. The body is not an error message.
  }
}

async function readTerminalEvent(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<Record<string, unknown>> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let eventName = '';
  let data: string[] = [];
  const onAbort = (): void => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  const take = (): Record<string, unknown> | undefined => {
    const raw = data.join('\n');
    const name = eventName;
    eventName = '';
    data = [];
    if (raw === '' && name === '') return undefined;
    if (raw === '[DONE]') {
      throw new ResponsesCallError('INCOMPLETE', 'openai-responses stream ended before response.completed');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ResponsesCallError('INCOMPLETE', 'openai-responses stream ended before response.completed');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ResponsesCallError('INCOMPLETE', 'openai-responses stream ended before response.completed');
    }
    const obj = parsed as Record<string, unknown>;
    const type = name || (typeof obj.type === 'string' ? obj.type : '');
    if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
      return { ...obj, type };
    }
    return undefined;
  };
  try {
    for (;;) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        let line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          const terminal = take();
          if (terminal) return terminal;
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim();
        else if (line.startsWith('data:')) data.push(line.slice('data:'.length).trimStart());
      }
    }
    if (data.length > 0 || eventName) {
      const terminal = take();
      if (terminal) return terminal;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  throw new ResponsesCallError('INCOMPLETE', 'openai-responses stream ended before response.completed');
}

export class OpenAIResponsesProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'openai-responses';
  readonly toolPolicy = 'disabled' as const;
  readonly model: string;
  private readonly auth: AuthInjector;
  private readonly credentialKind: 'api-key' | 'oauth';
  private readonly effectiveReasoningEffort?: string;
  private readonly checkConnection: () => Promise<ProviderStatus>;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(opts: OpenAIResponsesProviderOptions) {
    this.name = opts.name;
    this.model = opts.model;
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
    const body = responsesRequestBody(this.model, messages, systemPrompt, this.effectiveReasoningEffort);
    try {
      const { res, attempts } = await this.post(JSON.stringify(body), signal);
      if (!res.body) throw new ResponsesCallError('INCOMPLETE', 'openai-responses stream ended before response.completed', { attempts });
      const event = await readTerminalEvent(res.body, signal);
      const response = responseOf(event);
      const receipt = receiptFrom(this.model, response, attempts);
      const type = typeof event.type === 'string' ? event.type : '';
      const status = typeof response.status === 'string' ? response.status : '';
      if (type === 'response.failed' || status === 'failed') {
        const error = response.error;
        const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : 'unknown_error';
        throw new ResponsesCallError('FAILED', `openai-responses response failed: ${code}`, { attempts, upstreamCode: code, receipt });
      }
      if (type === 'response.incomplete' || status === 'incomplete' || status === 'cancelled' || status === 'in_progress' || status === 'queued') {
        const details = response.incomplete_details;
        const reason = details && typeof details === 'object' && typeof (details as { reason?: unknown }).reason === 'string'
          ? (details as { reason: string }).reason
          : status || 'incomplete';
        if (reason === 'max_output_tokens') {
          throw new IncompleteGenerationError(this.transport, 'token_limit', reason, receipt);
        }
        if (reason === 'content_filter') {
          throw new IncompleteGenerationError(this.transport, 'content_filter', reason, receipt);
        }
        throw new ResponsesCallError('INCOMPLETE', `openai-responses response incomplete: ${reason}`, { attempts, receipt });
      }
      if (type !== 'response.completed' || status !== 'completed') {
        throw new ResponsesCallError('INCOMPLETE', 'openai-responses stream ended before response.completed', { attempts, receipt });
      }
      const text = completedOutputText(response);
      if (text === undefined || !text.trim()) {
        throw new ResponsesCallError('NO_OUTPUT', 'openai-responses response had no output_text', { attempts, receipt });
      }
      return { text, receipt };
    } catch (err) {
      if (caller?.aborted) throw err;
      if (deadline.signal.aborted && !(err instanceof CallTimeoutError)) throw new CallTimeoutError(this.timeoutMs);
      if (err instanceof ResponsesCallError || err instanceof IncompleteGenerationError || err instanceof CallTimeoutError) throw err;
      if (err instanceof AuthError && err.code === 'UPSTREAM_AUTH_REJECTED') {
        throw new ResponsesCallError('UPSTREAM_AUTH_REJECTED', 'openai-responses upstream auth rejected', { status: 401, attempts: 1 });
      }
      if (isLocalFailure(err)) throw new ResponsesCallError('LOCAL_UNREACHABLE', 'openai-responses local-unreachable');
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
      const headers: Record<string, string> = { accept: 'application/json' };
      lease.apply(headers);
      delete headers['chatgpt-account-id'];
      const res = await this.fetchFn(OPENAI_MODELS_URL, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(this.timeoutMs),
      });
      await cancelBody(res);
      if (res.status === 401 || res.status === 403) {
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

  private async post(body: string, signal: AbortSignal): Promise<{ res: Response; attempts: number }> {
    const send = async (lease: AuthLease): Promise<Response> => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      };
      lease.apply(headers);
      delete headers['chatgpt-account-id'];
      if (this.credentialKind === 'oauth') assertDirectUseScope(bearerToken(headers));
      return this.fetchFn(OPENAI_RESPONSES_URL, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal,
      });
    };
    const first = await this.auth.acquire(signal);
    let attempts = 1;
    let res = await send(first);
    if (res.status === 401) {
      await cancelBody(res);
      let next: AuthLease;
      try {
        next = await this.auth.afterUnauthorized(first, signal);
      } catch (err) {
        if (err instanceof AuthError && err.code === 'UPSTREAM_AUTH_REJECTED') {
          throw new ResponsesCallError('UPSTREAM_AUTH_REJECTED', 'openai-responses upstream auth rejected', { status: 401, attempts });
        }
        throw err;
      }
      attempts = 2;
      res = await send(next);
    }
    if (res.status === 401) {
      await cancelBody(res);
      throw new ResponsesCallError('UPSTREAM_AUTH_REJECTED', 'openai-responses upstream auth rejected', { status: 401, attempts });
    }
    if (res.status >= 400) {
      const { detail, ...failure } = await readUpstreamFailure(res, signal);
      const error = new ResponsesCallError('UPSTREAM_ERROR', `openai-responses upstream error: ${detail}`, { ...failure, attempts });
      if (res.status === 400 && this.effectiveReasoningEffort !== undefined) {
        error.message +=
          ` [witan note: reasoning.effort "${this.effectiveReasoningEffort}" was sent with this request; ` +
          'a strict endpoint may have rejected it. The request was not retried without it.]';
      }
      throw error;
    }
    return { res, attempts };
  }
}
