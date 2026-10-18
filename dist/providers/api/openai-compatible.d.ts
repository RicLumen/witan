import type { AIProvider, ChatMessage, ProviderStatus } from '../types.js';
export declare class OpenAICompatibleProvider implements AIProvider {
    readonly name: string;
    readonly transport = "openai-compatible";
    readonly model: string;
    private readonly apiKey;
    private readonly baseURL?;
    private client;
    constructor(opts: {
        name: string;
        apiKey: string;
        model: string;
        baseURL?: string;
    });
    private getClient;
    chat(messages: ChatMessage[], systemPrompt?: string): Promise<string>;
    checkAvailability(): Promise<ProviderStatus>;
}
