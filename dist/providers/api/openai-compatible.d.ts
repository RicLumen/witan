import type { AIProvider, ChatMessage, ProviderStatus, ProviderCallOptions } from '../types.js';
export declare class OpenAICompatibleProvider implements AIProvider {
    readonly name: string;
    readonly transport = "openai-compatible";
    /** 纯 chat API：实现从不传递 tools 参数，可验证无工具（v2 zero-tool 准入通过）。 */
    readonly toolPolicy: "disabled";
    readonly model: string;
    private readonly apiKey;
    private readonly baseURL?;
    private readonly effectiveReasoningEffort?;
    private client;
    constructor(opts: {
        name: string;
        apiKey: string;
        model: string;
        baseURL?: string;
        effectiveReasoningEffort?: string;
    });
    private getClient;
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
}
