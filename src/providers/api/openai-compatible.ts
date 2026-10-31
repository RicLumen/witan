/**
 * OpenAI-compatible API provider.
 *
 * Protocol-neutral: works with OpenAI, any relay / gateway exposing the
 * OpenAI chat-completions protocol, or local servers. Endpoint choice is the
 * user's configuration decision.
 *
 * Honesty (R05/R18): empty key is `no_auth`, not a throw; /models listing is
 * a soft probe — a chat-only endpoint is not declared unavailable just
 * because it lacks model discovery.
 */
import OpenAI from 'openai';
import type { AIProvider, ChatMessage, ProviderStatus, ProviderCallOptions, ProviderReply, ReceiptSource } from '../types.js';
import { withRetry } from '../../utils/retry.js';
import { currentSignal, throwIfAborted } from '../../utils/cancellation.js';
import { assertCompleteGeneration } from './stop-reason.js';

export class OpenAICompatibleProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'openai-compatible';
  /** 纯 chat API：实现从不传递 tools 参数，可验证无工具（受限读证据准入按构造通过）。 */
  readonly toolPolicy = 'disabled' as const;
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseURL?: string;
  private readonly effectiveReasoningEffort?: string;
  /**
   * Receipt provenance. Explicitly configured by the caller (S2 sets
   * 'gateway' when the participant's connection routes through a
   * gateway). Undeclared: 'direct' only for the SDK's default endpoint
   * (no custom baseURL); a custom baseURL is 'unknown' — it may point
   * at a vendor endpoint, a relay, or a gateway, and witan must not
   * assert directness without a source declaration (S1 round-1 P1-2).
   *
   * The default is NOT snapshotted in the constructor: the SDK reads
   * OPENAI_BASE_URL lazily at first client creation, so a
   * construction-time snapshot could disagree with the endpoint the
   * SDK actually uses (S1 round-3 P1). Instead the default is resolved
   * in getClient(), at the same instant the SDK resolves its endpoint,
   * from the same inputs (explicit baseURL, then OPENAI_BASE_URL).
   * An explicit declaration always wins. Otherwise the source is resolved
   * in getClient(), at first client creation: 'direct' only when no
   * base URL is in play, 'unknown' for a custom endpoint.
   */
  private receiptSource: ReceiptSource | undefined;
  private client: OpenAI | null = null;

  constructor(opts: { name: string; apiKey: string; model: string; baseURL?: string; effectiveReasoningEffort?: string; receiptSource?: ReceiptSource }) {
    this.name = opts.name;
    this.model = opts.model;
    this.apiKey = opts.apiKey;
    this.baseURL = opts.baseURL;
    this.effectiveReasoningEffort = opts.effectiveReasoningEffort;
    this.receiptSource = opts.receiptSource;
  }

  /** Receipt source resolved when the client is first created. */
  private resolvedReceiptSource(): ReceiptSource {
    const current = this.receiptSource;
    if (current !== undefined) return current;
    const effectiveBaseURL = this.baseURL ?? process.env.OPENAI_BASE_URL;
    const source: ReceiptSource = effectiveBaseURL ? 'unknown' : 'direct';
    this.receiptSource = source;
    return source;
  }

  private getClient(): OpenAI {
    if (!this.apiKey) throw new Error(`API key missing for participant "${this.name}"`);
    if (!this.client) {
      this.resolvedReceiptSource();
      this.client = new OpenAI({ apiKey: this.apiKey, baseURL: this.baseURL, maxRetries: 0 });
    }
    return this.client;
  }

  async chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string> {
    return (await this.chatWithReceipt(messages, systemPrompt, options)).text;
  }

  async chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply> {
    const signal = currentSignal(options?.signal);
    throwIfAborted(signal);
    const client = this.getClient();
    const input: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    if (systemPrompt) input.push({ role: 'system', content: systemPrompt });
    for (const m of messages) {
      input.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
    }
    // Native reasoning-effort passthrough (runtime spec §3): top-level
    // Chat Completions field. The SDK's ReasoningEffort union lacks
    // native values like max/ultra, so the field is typed locally as a
    // plain string and the original value is sent unmodified — never
    // downgraded to fit the SDK union.
    type ChatParams = Omit<OpenAI.Chat.ChatCompletionCreateParamsNonStreaming, 'reasoning_effort'> & {
      reasoning_effort?: string;
    };
    const params: ChatParams = { model: this.model, messages: input };
    if (this.effectiveReasoningEffort !== undefined) params.reasoning_effort = this.effectiveReasoningEffort;
    let result;
    try {
      result = await client.chat.completions.create(
        params as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
        { signal },
      );
    } catch (err) {
      // Unverified-failure policy (spec §4): the ORIGINAL error object
      // is rethrown — only a hint is appended to its message, so the
      // SDK error's class and structured fields (status, param, ...)
      // survive for callers. The request is NEVER retried without the
      // value.
      if (this.effectiveReasoningEffort !== undefined && (err as { status?: number }).status === 400) {
        const original = err as Error;
        if (!original.message.includes('[witan note:')) {
          original.message +=
            ` [witan note: reasoning_effort "${this.effectiveReasoningEffort}" was sent with this request; ` +
            `a strict endpoint may have rejected it. The request was not retried without it.]`;
        }
      }
      throw err;
    }
    const choice = result.choices[0];
    const usage = result.usage;
    // Built before the stop check so a truncated completion still
    // carries reported usage. The partial text is not copied onto it.
    const receipt: ProviderReply['receipt'] = {
      requestedModel: this.model,
      reportedModel: typeof result.model === 'string' && result.model ? result.model : null,
      usage: {
        input: usage?.prompt_tokens,
        output: usage?.completion_tokens,
        cached: usage?.prompt_tokens_details?.cached_tokens ?? undefined,
        reasoning: usage?.completion_tokens_details?.reasoning_tokens ?? undefined,
        basis: usage ? 'reported' : 'unknown',
      },
      responseId: typeof result.id === 'string' && result.id ? result.id : undefined,
      source: this.resolvedReceiptSource(),
    };
    // length / content_filter (and max_tokens, the same limit under
    // another name) are incomplete. The partial text is not an answer.
    assertCompleteGeneration(this.transport, choice?.finish_reason, receipt);
    const text = choice?.message?.content ?? '';
    if (!text.trim()) throw new Error('Empty response from OpenAI-compatible endpoint');
    return { text, receipt };
  }

  async checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus> {
    const signal = currentSignal(options?.signal);
    throwIfAborted(signal);
    if (!this.apiKey) {
      return { available: false, reason: 'no_auth', detail: 'API key not configured' };
    }
    // Soft probe: /models is optional. A 404/unsupported there does not mean
    // chat is unavailable (R18). We only hard-fail on auth errors.
    try {
      await withRetry(() => this.getClient().models.list({ signal }), { maxAttempts: 2, signal });
      return { available: true, detail: `endpoint reachable, model discovery ok (${this.model} not verified)` };
    } catch (err) {
      throwIfAborted(signal);
      const msg = (err as Error).message ?? '';
      const status = (err as { status?: number }).status;
      if (status === 401) return { available: false, reason: 'no_auth', detail: msg.slice(0, 200) };
      if (status === 403 || status === 404 || status === 405) {
        return {
          available: true,
          detail: `model enumeration unavailable (HTTP ${status}); chat capability unverified, will attempt`,
        };
      }
      if (status === 429) {
        return { available: false, reason: 'quota_exhausted', detail: msg.slice(0, 200) };
      }
      return { available: false, reason: 'error', detail: msg.slice(0, 200) };
    }
  }
}
