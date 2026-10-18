import type { AIProvider, ChatMessage, ProviderStatus } from '../types.js';
export declare class GeminiApiProvider implements AIProvider {
    readonly name: string;
    readonly transport = "gemini-api";
    readonly model: string;
    private readonly apiKey;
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
