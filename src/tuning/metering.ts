/**
 * metering wrapper：包住 provider 实例，记录每次真实 chat() 调用的
 * messages + systemPrompt + 响应文本，供调优估计 token 用。
 * 只记录实际发出的调用；配额耗尽而未发出的调用从不到达 chat()。
 */
import type { AIProvider, ChatMessage, ProviderCallOptions } from '../providers/types.js';
import { estimateTokens } from '../consensus/metering.js';

export interface MeteredCall {
  messages: ChatMessage[];
  systemPrompt?: string;
  response: string;
}

export function meteredProvider(inner: AIProvider, sink: MeteredCall[]): AIProvider {
  return {
    name: inner.name,
    transport: inner.transport,
    model: inner.model,
    toolPolicy: inner.toolPolicy,
    chat: async (messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions) => {
      const response = await inner.chat(messages, systemPrompt, options);
      sink.push({ messages, systemPrompt, response });
      return response;
    },
    checkAvailability: (options?: ProviderCallOptions) => inner.checkAvailability(options),
    ...(inner.dispose ? { dispose: () => inner.dispose!() } : {}),
  };
}

/** 对实际调用求 estimateTokens 之和（字符估算，非账单口径）。 */
export function meteredTokens(calls: MeteredCall[]): number {
  let total = 0;
  for (const call of calls) {
    total += estimateTokens(call.messages.map((m) => m.content).join('\n'));
    if (call.systemPrompt) total += estimateTokens(call.systemPrompt);
    total += estimateTokens(call.response);
  }
  return total;
}
