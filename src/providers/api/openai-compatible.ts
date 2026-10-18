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
import type { AIProvider, ChatMessage, ProviderStatus } from '../types.js';
import { withRetry } from '../../utils/retry.js';

export class OpenAICompatibleProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'openai-compatible';
  /** 纯 chat API：实现从不传递 tools 参数，可验证无工具（v2 zero-tool 准入通过）。 */
  readonly toolPolicy = 'disabled' as const;
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseURL?: string;
  private client: OpenAI | null = null;

  constructor(opts: { name: string; apiKey: string; model: string; baseURL?: string }) {
    this.name = opts.name;
    this.model = opts.model;
    this.apiKey = opts.apiKey ?? '';
    this.baseURL = opts.baseURL;
  }

  private getClient(): OpenAI {
    if (!this.apiKey) throw new Error(`API key missing for participant "${this.name}"`);
    if (!this.client) this.client = new OpenAI({ apiKey: this.apiKey, baseURL: this.baseURL });
    return this.client;
  }

  async chat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
    const client = this.getClient();
    const input: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    if (systemPrompt) input.push({ role: 'system', content: systemPrompt });
    for (const m of messages) {
      input.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
    }
    const result = await withRetry(() =>
      client.chat.completions.create({ model: this.model, messages: input })
    );
    const text = result.choices[0]?.message?.content ?? '';
    if (!text.trim()) throw new Error('Empty response from OpenAI-compatible endpoint');
    return text;
  }

  async checkAvailability(): Promise<ProviderStatus> {
    if (!this.apiKey) {
      return { available: false, reason: 'no_auth', detail: 'API key not configured' };
    }
    // Soft probe: /models is optional. A 404/unsupported there does not mean
    // chat is unavailable (R18). We only hard-fail on auth errors.
    try {
      await withRetry(() => this.getClient().models.list(), { maxAttempts: 2 });
      return { available: true, detail: `endpoint reachable, model discovery ok (${this.model} not verified)` };
    } catch (err) {
      const msg = (err as Error).message ?? '';
      if (/401/.test(msg)) return { available: false, reason: 'no_auth', detail: msg.slice(0, 200) };
      if (/403/.test(msg)) return { available: false, reason: 'error', detail: `forbidden: ${msg.slice(0, 160)}` };
      if (/404|not found|not supported/i.test(msg)) {
        return {
          available: true,
          detail: 'endpoint reachable; model discovery unsupported — chat capability unverified, will attempt',
        };
      }
      if (/429|quota|rate limit/i.test(msg)) {
        return { available: false, reason: 'quota_exhausted', detail: msg.slice(0, 200) };
      }
      return { available: false, reason: 'error', detail: msg.slice(0, 200) };
    }
  }
}
