/** Mock provider for unit tests. Deterministic, no network. */
import type { AIProvider, ChatMessage, ProviderStatus } from './types.js';
export declare class MockProvider implements AIProvider {
    readonly name: string;
    readonly transport = "mock";
    readonly model = "mock";
    private replies;
    private cursor;
    readonly calls: {
        messages: ChatMessage[];
        systemPrompt?: string;
    }[];
    constructor(name?: string, replies?: string[]);
    chat(messages: ChatMessage[], systemPrompt?: string): Promise<string>;
    checkAvailability(): Promise<ProviderStatus>;
}
