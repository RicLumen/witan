/** Google Gemini API provider (AI Studio key, incl. free tier). */
import { GoogleGenerativeAI } from '@google/generative-ai';
import { withRetry } from '../../utils/retry.js';
export class GeminiApiProvider {
    name;
    transport = 'gemini-api';
    model;
    client;
    constructor(opts) {
        if (!opts.apiKey)
            throw new Error(`Gemini API key missing for participant "${opts.name}"`);
        this.name = opts.name;
        this.model = opts.model;
        this.client = new GoogleGenerativeAI(opts.apiKey);
    }
    async chat(messages, systemPrompt) {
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
        if (!text.trim())
            throw new Error('Gemini returned empty response');
        return text;
    }
    async checkAvailability() {
        // Lightweight: list models. Does not consume meaningful quota.
        try {
            const model = this.client.getGenerativeModel({ model: this.model });
            await withRetry(() => model.generateContent('ping'), { maxAttempts: 2 });
            return { available: true, detail: this.model };
        }
        catch (err) {
            const msg = err.message ?? '';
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
