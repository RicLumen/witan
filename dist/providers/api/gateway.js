import { currentSignal, throwIfAborted } from '../../utils/cancellation.js';
export class GatewayApiProvider {
    name;
    transport = 'gateway';
    toolPolicy = 'disabled';
    model;
    client;
    incomingPath;
    effectiveReasoningEffort;
    receiptSource;
    checkConnection;
    constructor(opts) {
        this.name = opts.name;
        this.model = opts.model;
        this.client = opts.client;
        this.incomingPath = opts.incomingPath;
        this.effectiveReasoningEffort = opts.effectiveReasoningEffort;
        this.receiptSource = opts.receiptSource;
        this.checkConnection = opts.checkConnection;
    }
    async chat(messages, systemPrompt, options) {
        return (await this.chatWithReceipt(messages, systemPrompt, options)).text;
    }
    async chatWithReceipt(messages, systemPrompt, options) {
        const signal = currentSignal(options?.signal);
        throwIfAborted(signal);
        const input = [];
        if (systemPrompt)
            input.push({ role: 'system', content: systemPrompt });
        for (const m of messages) {
            input.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
        }
        const body = { model: this.model, messages: input };
        if (this.effectiveReasoningEffort !== undefined)
            body.reasoning_effort = this.effectiveReasoningEffort;
        const res = await this.client.send({
            method: 'POST',
            path: this.incomingPath,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify(body)),
            signal,
        });
        if (res.status >= 400) {
            throw new Error(`gateway upstream error: ${res.status}`);
        }
        const chunks = [];
        for await (const chunk of res.body)
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        let parsed;
        try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        }
        catch {
            throw new Error('gateway upstream returned a non-JSON chat response');
        }
        const text = parsed.choices?.[0]?.message?.content ?? '';
        if (!text.trim())
            throw new Error('Empty response from gateway endpoint');
        const usage = parsed.usage;
        return {
            text,
            receipt: {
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
                source: this.receiptSource ?? 'unknown',
                attempts: res.attempts,
            },
        };
    }
    async checkAvailability(options) {
        const signal = currentSignal(options?.signal);
        throwIfAborted(signal);
        return this.checkConnection();
    }
}
