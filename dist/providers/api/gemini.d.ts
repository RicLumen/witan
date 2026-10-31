import type { AIProvider, ChatMessage, ProviderStatus, ProviderCallOptions, ProviderReply } from '../types.js';
export declare class GeminiApiProvider implements AIProvider {
    readonly name: string;
    readonly transport = "gemini-api";
    /** 纯 chat API：实现从不传递 tools 参数，可验证无工具（受限读证据准入按构造通过）。 */
    readonly toolPolicy: "disabled";
    readonly model: string;
    private readonly apiKey;
    private readonly effectiveReasoningEffort?;
    private readonly timeoutMs;
    private client;
    constructor(opts: {
        name: string;
        apiKey: string;
        model: string;
        baseURL?: string;
        effectiveReasoningEffort?: string;
        timeoutMs?: number;
    });
    private getClient;
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply>;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
}
