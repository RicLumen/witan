/**
 * metering wrapper：包住 provider 实例，记录每次真实 chat() 调用。
 * 调用开始时即记录输入（messages + systemPrompt），成功后补响应；
 * 失败的调用同样留痕（ok=false、无响应），因为请求已经发出——
 * 只统计成功调用会低估失败较多格点的成本。
 */
import type { AIProvider, ChatMessage, ProviderReceipt } from '../providers/types.js';
export interface MeteredCall {
    messages: ChatMessage[];
    systemPrompt?: string;
    /** 成功时为响应文本；失败时为空。 */
    response: string;
    ok: boolean;
    /** 成功且内层提供回执时为该回执；否则缺失（不得编造）。 */
    receipt?: ProviderReceipt;
}
export declare function meteredProvider(inner: AIProvider, sink: MeteredCall[]): AIProvider;
/**
 * 对实际调用求 estimateTokens 之和（字符估算，非账单口径）。
 * 输入 token 对成功与失败调用都计；响应 token 只对成功调用计。
 */
export declare function meteredTokens(calls: MeteredCall[]): number;
