import { type AIProvider, type ChatMessage, type ProviderStatus, type ProviderCallOptions, type ProviderReply } from '../types.js';
export declare class OpenAICompatibleProvider implements AIProvider {
    readonly name: string;
    readonly transport = "openai-compatible";
    /** 纯 chat API：实现从不传递 tools 参数，可验证无工具（受限读证据准入按构造通过）。 */
    readonly toolPolicy: "disabled";
    readonly model: string;
    private readonly apiKey;
    private readonly baseURL?;
    private readonly effectiveReasoningEffort?;
    private readonly timeoutMs;
    /**
     * Receipt provenance is the transport's endpoint, not a config
     * declaration (UAA-L06). 'direct' only for the SDK's default endpoint
     * (no custom baseURL and no OPENAI_BASE_URL). A custom base URL is
     * 'unknown': it may be a vendor, a relay, or a gateway, and a
     * participant `receipt_source` must not relabel it.
     *
     * Resolved in getClient(), at the same instant the SDK resolves its
     * endpoint, from the same inputs (explicit baseURL, then
     * OPENAI_BASE_URL). Not snapshotted in the constructor: the SDK reads
     * OPENAI_BASE_URL lazily at first client creation (S1 round-3 P1).
     */
    private resolvedSource;
    private client;
    constructor(opts: {
        name: string;
        apiKey: string;
        model: string;
        baseURL?: string;
        effectiveReasoningEffort?: string;
        timeoutMs?: number;
    });
    /** Receipt source resolved when the client is first created. */
    private resolvedReceiptSource;
    private getClient;
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply>;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
}
