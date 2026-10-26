import type { AIProvider, ChatMessage, ProviderStatus, ProviderCallOptions, ProviderReply, ReceiptSource } from '../types.js';
export declare class OpenAICompatibleProvider implements AIProvider {
    readonly name: string;
    readonly transport = "openai-compatible";
    /** 纯 chat API：实现从不传递 tools 参数，可验证无工具（受限读证据准入按构造通过）。 */
    readonly toolPolicy: "disabled";
    readonly model: string;
    private readonly apiKey;
    private readonly baseURL?;
    private readonly effectiveReasoningEffort?;
    /**
     * Receipt provenance. 'direct' by default; S2 sets 'gateway' when the
     * participant's connection routes through a gateway (e.g. magpie),
     * so gateway-routed calls are never mislabeled as direct.
     */
    private readonly receiptSource;
    private client;
    constructor(opts: {
        name: string;
        apiKey: string;
        model: string;
        baseURL?: string;
        effectiveReasoningEffort?: string;
        receiptSource?: ReceiptSource;
    });
    private getClient;
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply>;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
}
