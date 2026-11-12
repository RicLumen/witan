/**
 * Native gateway API provider (S3 production wiring, F5).
 *
 * Sends OpenAI-style chat completions through the host-held gateway
 * client — the credential never enters this provider's environment;
 * the forwarder injects it per call. Chat wire only: any other wire
 * protocol is rejected at factory time, never silently misrouted.
 *
 * Tool-free by construction (the request body never carries a tools
 * field), so restricted-read admission passes by construction like
 * the openai-compatible provider.
 */
import type { GatewayClient } from '../../gateway/client.js';
import { probeEndpoint } from '../reachability.js';
import { currentSignal, throwIfAborted } from '../../utils/cancellation.js';
import { CallTimeoutError, DEFAULT_CALL_TIMEOUT_MS } from '../deadline.js';
import {
  upstreamReportedFrom,
  type AIProvider, type ChatMessage, type ProviderCallOptions, type ProviderReceipt, type ProviderReply, type ProviderStatus,
} from '../types.js';
import { assertCompleteGeneration, GenerationCallError } from './stop-reason.js';

/**
 * Structured upstream failure (round-2 fix): unlike a plain Error, it
 * carries the upstream status, the structured code, and the actual
 * upstream send count, so the failure path can meter attempts exactly
 * like the success path's receipt does.
 */
export class GatewayUpstreamError extends Error {
  readonly code: string;
  readonly status: number;
  readonly attempts: number;
  constructor(status: number, attempts: number) {
    super(`gateway upstream error: ${status}`);
    this.name = 'GatewayUpstreamError';
    this.status = status;
    this.attempts = attempts;
    this.code = status === 401 ? 'UPSTREAM_AUTH_REJECTED' : 'UPSTREAM_ERROR';
  }
}

export interface GatewayApiProviderOptions {
  name: string;
  model: string;
  client: GatewayClient;
  /** Connection origin. Doctor probes it; a refused socket is not an upstream error. */
  endpoint: string;
  /** Incoming path of the profile's chat route (e.g. /v1/chat/completions). */
  incomingPath: string;
  effectiveReasoningEffort?: string;
  /** Re-resolves the connection and checks admission currency. */
  checkConnection: () => Promise<ProviderStatus>;
  /** Generation deadline. Default matches the CLI transports (10 minutes). */
  timeoutMs?: number;
}

function headerText(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name];
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

interface ChatCompletionResponse {
  id?: string;
  model?: string;
  /** Boolean source metadata. Any other JSON value is not proof. */
  upstream_reported?: unknown;
  choices?: Array<{ finish_reason?: string | null; message?: { content?: string | null } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

export class GatewayApiProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'gateway';
  readonly toolPolicy = 'disabled' as const;
  readonly model: string;
  private readonly client: GatewayClient;
  private readonly endpoint: string;
  private readonly incomingPath: string;
  private readonly effectiveReasoningEffort?: string;
  private readonly checkConnection: () => Promise<ProviderStatus>;
  private readonly timeoutMs: number;

  constructor(opts: GatewayApiProviderOptions) {
    this.name = opts.name;
    this.model = opts.model;
    this.client = opts.client;
    this.endpoint = opts.endpoint;
    this.incomingPath = opts.incomingPath;
    this.effectiveReasoningEffort = opts.effectiveReasoningEffort;
    this.checkConnection = opts.checkConnection;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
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
    const input: Array<{ role: string; content: string }> = [];
    if (systemPrompt) input.push({ role: 'system', content: systemPrompt });
    for (const m of messages) {
      input.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
    }
    const body: Record<string, unknown> = { model: this.model, messages: input };
    if (this.effectiveReasoningEffort !== undefined) body.reasoning_effort = this.effectiveReasoningEffort;
    try {
      const res = await this.client.send({
        method: 'POST',
        path: this.incomingPath,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(body)),
        signal,
      });
      if (res.status >= 400) {
        throw new GatewayUpstreamError(res.status, res.attempts);
      }
      const chunks: Buffer[] = [];
      // A stalled body is the same hang as a stalled handshake. Destroy
      // the stream when the deadline (or the caller) aborts.
      const stopBody = () => { res.body.destroy(); };
      signal.addEventListener('abort', stopBody, { once: true });
      try {
        for await (const chunk of res.body) {
          throwIfAborted(signal);
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      } finally {
        signal.removeEventListener('abort', stopBody);
      }
      let parsed: ChatCompletionResponse;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChatCompletionResponse;
      } catch {
        throw new Error('gateway upstream returned a non-JSON chat response');
      }
      const choice = parsed.choices?.[0];
      const usage = parsed.usage;
      const upstreamReported = upstreamReportedFrom(parsed.upstream_reported);
      const reportedProvider = headerText(res.headers, 'x-magpie-provider');
      const reportedGatewayModel = headerText(res.headers, 'x-magpie-model');
      const gatewayReported = reportedProvider || reportedGatewayModel
        ? {
          ...(reportedProvider ? { provider: reportedProvider } : {}),
          ...(reportedGatewayModel ? { model: reportedGatewayModel } : {}),
        }
        : undefined;
      // This transport is the gateway. The receipt source is that fact.
      // A participant receipt_source does not relabel it (UAA-L06).
      const receipt: ProviderReceipt = {
        requestedModel: this.model,
        reportedModel: typeof parsed.model === 'string' && parsed.model ? parsed.model : null,
        usage: {
          input: usage?.prompt_tokens,
          output: usage?.completion_tokens,
          cached: usage?.prompt_tokens_details?.cached_tokens ?? undefined,
          reasoning: usage?.completion_tokens_details?.reasoning_tokens ?? undefined,
          basis: usage ? 'reported' : 'unknown',
        },
        responseId: typeof parsed.id === 'string' && parsed.id ? parsed.id : undefined,
        source: 'gateway',
        attempts: res.attempts,
        ...(upstreamReported !== undefined ? { upstreamReported } : {}),
        ...(gatewayReported ? { gatewayReported } : {}),
      };
      assertCompleteGeneration(this.transport, choice?.finish_reason, receipt);
      const text = choice?.message?.content ?? '';
      if (!text.trim()) throw new GenerationCallError('NO_OUTPUT', 'Empty response from gateway endpoint', receipt);
      return { text, receipt };
    } catch (err) {
      // The caller's abort is the caller's error. Our deadline is a
      // failed attempt with a stable message.
      if (caller?.aborted) throw err;
      if (deadline.signal.aborted) throw new CallTimeoutError(this.timeoutMs);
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
    throwIfAborted(signal);
    const reach = await probeEndpoint(this.endpoint);
    if (reach === 'local-unreachable') {
      return { available: false, reason: 'local-unreachable', detail: 'local-unreachable: local service unreachable' };
    }
    return status;
  }
}
