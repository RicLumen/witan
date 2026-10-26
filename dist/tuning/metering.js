import { estimateTokens } from '../consensus/metering.js';
export function meteredProvider(inner, sink) {
    return {
        name: inner.name,
        transport: inner.transport,
        model: inner.model,
        toolPolicy: inner.toolPolicy,
        // 包装不得丢失准入能力：restrictedReadBinding 与 chatWithReceipt
        // 均须委托给内层，否则包装后的参与者会被误判为无证据/无回执。
        ...(inner.restrictedReadBinding ? { restrictedReadBinding: () => inner.restrictedReadBinding() } : {}),
        chat: async (messages, systemPrompt, options) => {
            const call = { messages, systemPrompt, response: '', ok: false };
            sink.push(call);
            // Prefer the receipt path when the inner provider has one: one
            // attempt, receipt captured; otherwise plain chat, no receipt.
            if (inner.chatWithReceipt) {
                const reply = await inner.chatWithReceipt(messages, systemPrompt, options);
                call.response = reply.text;
                call.receipt = reply.receipt;
                call.ok = true;
                return reply.text;
            }
            const response = await inner.chat(messages, systemPrompt, options);
            call.response = response;
            call.ok = true;
            return response;
        },
        ...(inner.chatWithReceipt
            ? {
                chatWithReceipt: async (messages, systemPrompt, options) => {
                    const call = { messages, systemPrompt, response: '', ok: false };
                    sink.push(call);
                    const reply = await inner.chatWithReceipt(messages, systemPrompt, options);
                    call.response = reply.text;
                    call.receipt = reply.receipt;
                    call.ok = true;
                    return reply;
                },
            }
            : {}),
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
