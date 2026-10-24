import { estimateTokens } from '../consensus/metering.js';
export function meteredProvider(inner, sink) {
    return {
        name: inner.name,
        transport: inner.transport,
        model: inner.model,
        toolPolicy: inner.toolPolicy,
        chat: async (messages, systemPrompt, options) => {
            const response = await inner.chat(messages, systemPrompt, options);
            sink.push({ messages, systemPrompt, response });
            return response;
        },
        checkAvailability: (options) => inner.checkAvailability(options),
        ...(inner.dispose ? { dispose: () => inner.dispose() } : {}),
    };
}
/** 对实际调用求 estimateTokens 之和（字符估算，非账单口径）。 */
export function meteredTokens(calls) {
    let total = 0;
    for (const call of calls) {
        total += estimateTokens(call.messages.map((m) => m.content).join('\n'));
        if (call.systemPrompt)
            total += estimateTokens(call.systemPrompt);
        total += estimateTokens(call.response);
    }
    return total;
}
