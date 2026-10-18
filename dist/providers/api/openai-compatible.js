/**
 * OpenAI-compatible API provider.
 *
 * Protocol-neutral: works with OpenAI, any relay / gateway exposing the
 * OpenAI chat-completions protocol, or local servers. Endpoint choice is the
 * user's configuration decision.
 */
import OpenAI from 'openai';
import { withRetry } from '../../utils/retry.js';
export class OpenAICompatibleProvider {
    name;
    transport = 'openai-compatible';
    model;
    client;
    constructor(opts) {
        if (!opts.apiKey)
            throw new Error(`API key missing for participant "${opts.name}"`);
        this.name = opts.name;
        this.model = opts.model;
        this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
    }
    async chat(messages, systemPrompt) {
        const input = [];
        if (systemPrompt)
            input.push({ role: 'system', content: systemPrompt });
        for (const m of messages) {
            input.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
        }
        const result = await withRetry(() => this.client.chat.completions.create({ model: this.model, messages: input }));
        const text = result.choices[0]?.message?.content ?? '';
        if (!text.trim())
            throw new Error('Empty response from OpenAI-compatible endpoint');
        return text;
    }
    async checkAvailability() {
        try {
            await withRetry(() => this.client.models.list(), { maxAttempts: 2 });
            return { available: true, detail: this.model };
        }
        catch (err) {
            const msg = err.message ?? '';
            return { available: false, reason: /401|403/.test(msg) ? 'no_auth' : 'error', detail: msg.slice(0, 200) };
        }
    }
}
