/**
 * metering wrapper：包住 provider 实例，记录每次真实 chat() 调用。
 * 调用开始时即记录输入（messages + systemPrompt），成功后补响应；
 * 失败的调用同样留痕（ok=false、无响应），因为请求已经发出——
 * 只统计成功调用会低估失败较多格点的成本。
 */
import type { AIProvider, ChatMessage, ProviderCallOptions } from '../providers/types.js';
import { estimateTokens } from '../consensus/metering.js';

export interface MeteredCall {
  messages: ChatMessage[];
  systemPrompt?: string;
  /** 成功时为响应文本；失败时为空。 */
  response: string;
  ok: boolean;
}

export function meteredProvider(inner: AIProvider, sink: MeteredCall[]): AIProvider {
  return {
    name: inner.name,
    transport: inner.transport,
    model: inner.model,
    toolPolicy: inner.toolPolicy,
    chat: async (messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions) => {
      const call: MeteredCall = { messages, systemPrompt, response: '', ok: false };
      sink.push(call);
      const response = await inner.chat(messages, systemPrompt, options);
      call.response = response;
      call.ok = true;
      return response;
    },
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
