/**
 * metering wrapper：包住 provider 实例，记录每次真实 chat() 调用。
 * 调用开始时即记录输入（messages + systemPrompt），成功后补响应；
 * 失败的调用同样留痕（ok=false、无响应），因为请求已经发出——
 * 只统计成功调用会低估失败较多格点的成本。
 */
import type { AIProvider, ChatMessage, ProviderCallOptions, ProviderReceipt } from '../providers/types.js';
import { estimateTokens } from '../consensus/metering.js';

export interface MeteredCall {
  messages: ChatMessage[];
  systemPrompt?: string;
  /** 成功时为响应文本；失败时为空。 */
  response: string;
  ok: boolean;
  /** 成功且内层提供回执时为该回执；否则缺失（不得编造）。 */
  receipt?: ProviderReceipt;
}

export function meteredProvider(inner: AIProvider, sink: MeteredCall[]): AIProvider {
  return {
    name: inner.name,
    transport: inner.transport,
    model: inner.model,
    toolPolicy: inner.toolPolicy,
    // 包装不得丢失准入能力：restrictedReadBinding 与 chatWithReceipt
    // 均须委托给内层，否则包装后的参与者会被误判为无证据/无回执。
    ...(inner.restrictedReadBinding ? { restrictedReadBinding: () => inner.restrictedReadBinding!() } : {}),
    chat: async (messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions) => {
      const call: MeteredCall = { messages, systemPrompt, response: '', ok: false };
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
        chatWithReceipt: async (messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions) => {
          const call: MeteredCall = { messages, systemPrompt, response: '', ok: false };
          sink.push(call);
          const reply = await inner.chatWithReceipt!(messages, systemPrompt, options);
          call.response = reply.text;
          call.receipt = reply.receipt;
          call.ok = true;
          return reply;
        },
      }
      : {}),
    checkAvailability: (options?: ProviderCallOptions) => inner.checkAvailability(options),
    ...(inner.dispose ? { dispose: () => inner.dispose!() } : {}),
  };
}

/**
 * 对实际调用求 estimateTokens 之和（字符估算，非账单口径）。
 * 输入 token 对成功与失败调用都计；响应 token 只对成功调用计。
 */
export function meteredTokens(calls: MeteredCall[]): number {
  let total = 0;
  for (const call of calls) {
    total += estimateTokens(call.messages.map((m) => m.content).join('\n'));
    if (call.systemPrompt) total += estimateTokens(call.systemPrompt);
    if (call.ok) total += estimateTokens(call.response);
  }
  return total;
}
