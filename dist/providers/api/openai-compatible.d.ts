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
     * Receipt provenance. Explicitly configured by the caller (S2 sets
     * 'gateway' when the participant's connection routes through a
     * gateway). Undeclared: 'direct' only for the SDK's default endpoint
     * (no custom baseURL); a custom baseURL is 'unknown' — it may point
     * at a vendor endpoint, a relay, or a gateway, and witan must not
     * assert directness without a source declaration (S1 round-1 P1-2).
     *
     * The default is NOT snapshotted in the constructor: the SDK reads
     * OPENAI_BASE_URL lazily at first client creation, so a
     * construction-time snapshot could disagree with the endpoint the
     * SDK actually uses (S1 round-3 P1). Instead the default is resolved
     * in getClient(), at the same instant the SDK resolves its endpoint,
     * from the same inputs (explicit baseURL, then OPENAI_BASE_URL).
     * An explicit declaration always wins. Otherwise the source is resolved
     * in getClient(), at first client creation: 'direct' only when no
     * base URL is in play, 'unknown' for a custom endpoint.
     */
    private receiptSource;
    private client;
    constructor(opts: {
        name: string;
        apiKey: string;
        model: string;
        baseURL?: string;
        effectiveReasoningEffort?: string;
        receiptSource?: ReceiptSource;
    });
    /** Receipt source resolved when the client is first created. */
    private resolvedReceiptSource;
    private getClient;
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply>;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
}
