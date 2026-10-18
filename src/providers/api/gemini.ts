/** Google Gemini API provider (AI Studio key, incl. free tier). */
import { GoogleGenerativeAI } from '@google/generative-ai';
import type { AIProvider, ChatMessage, ProviderStatus } from '../types.js';
import { withRetry } from '../../utils/retry.js';

export class GeminiApiProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'gemini-api';
  readonly model: string;
  private client: GoogleGenerativeAI;

  constructor(opts: { name: string; apiKey: string; model: string }) {
    if (!opts.apiKey) throw new Error(`Gemini API key missing for participant "${opts.name}"`);
    this.name = opts.name;
    this.model = opts.model;
    this.client = new GoogleGenerativeAI(opts.apiKey);
  }

  async chat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
    const model = this.client.getGenerativeModel({
      model: this.model,
      systemInstruction: systemPrompt ? { role: 'user', parts: [{ text: systemPrompt }] } : undefined,
    });
    const history = messages.slice(0, -1).map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    const chat = model.startChat({ history });
    const last = messages[messages.length - 1];
    const result = await withRetry(() => chat.sendMessage(last.content));
    const text = result.response.text();
    if (!text.trim()) throw new Error('Gemini returned empty response');
    return text;
  }

  async checkAvailability(): Promise<ProviderStatus> {
    // Lightweight: list models. Does not consume meaningful quota.
    try {
      const model = this.client.getGenerativeModel({ model: this.model });
      await withRetry(() => model.generateContent('ping'), { maxAttempts: 2 });
      return { available: true, detail: this.model };
    } catch (err) {
      const msg = (err as Error).message ?? '';
      if (/429|quota/i.test(msg)) {
        return { available: false, reason: 'quota_exhausted', detail: msg.slice(0, 200) };
      }
      if (/404|not found|not supported/i.test(msg)) {
        return { available: false, reason: 'plan_ineligible', detail: msg.slice(0, 200) };
      }
      return { available: false, reason: 'error', detail: msg.slice(0, 200) };
    }
  }
}
