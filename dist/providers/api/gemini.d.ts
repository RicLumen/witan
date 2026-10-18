import type { AIProvider, ChatMessage, ProviderStatus } from '../types.js';
export declare class GeminiApiProvider implements AIProvider {
    readonly name: string;
    readonly transport = "gemini-api";
    readonly model: string;
    private client;
    constructor(opts: {
        name: string;
        apiKey: string;
        model: string;
    });
    chat(messages: ChatMessage[], systemPrompt?: string): Promise<string>;
    checkAvailability(): Promise<ProviderStatus>;
}
