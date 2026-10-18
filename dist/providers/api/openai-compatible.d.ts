import type { AIProvider, ChatMessage, ProviderStatus } from '../types.js';
export declare class OpenAICompatibleProvider implements AIProvider {
    readonly name: string;
    readonly transport = "openai-compatible";
    readonly model: string;
    private client;
    constructor(opts: {
        name: string;
        apiKey: string;
        model: string;
        baseURL?: string;
    });
    chat(messages: ChatMessage[], systemPrompt?: string): Promise<string>;
    checkAvailability(): Promise<ProviderStatus>;
}
