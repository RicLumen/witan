/**
 * metering wrapper：包住 provider 实例，记录每次真实 chat() 调用的
 * messages + systemPrompt + 响应文本，供调优估计 token 用。
 * 只记录实际发出的调用；配额耗尽而未发出的调用从不到达 chat()。
 */
import type { AIProvider, ChatMessage } from '../providers/types.js';
export interface MeteredCall {
    messages: ChatMessage[];
    systemPrompt?: string;
    response: string;
}
export declare function meteredProvider(inner: AIProvider, sink: MeteredCall[]): AIProvider;
/** 对实际调用求 estimateTokens 之和（字符估算，非账单口径）。 */
export declare function meteredTokens(calls: MeteredCall[]): number;
