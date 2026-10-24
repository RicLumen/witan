import { estimateTokens } from '../consensus/metering.js';
export function meteredProvider(inner, sink) {
    return {
        name: inner.name,
        transport: inner.transport,
        model: inner.model,
        toolPolicy: inner.toolPolicy,
        chat: async (messages, systemPrompt, options) => {
            const call = { messages, systemPrompt, response: '', ok: false };
            sink.push(call);
            const response = await inner.chat(messages, systemPrompt, options);
            call.response = response;
            call.ok = true;
            return response;
        },
        checkAvailability: (options) => inner.checkAvailability(options),
        ...(inner.dispose ? { dispose: () => inner.dispose() } : {}),
    };
}
/**
 * 对实际调用求 estimateTokens 之和（字符估算，非账单口径）。
 * 输入 token 对成功与失败调用都计；响应 token 只对成功调用计。
 */
export function meteredTokens(calls) {
    let total = 0;
    for (const call of calls) {
        total += estimateTokens(call.messages.map((m) => m.content).join('\n'));
        if (call.systemPrompt)
            total += estimateTokens(call.systemPrompt);
        if (call.ok)
            total += estimateTokens(call.response);
    }
    return total;
}
