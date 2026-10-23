/** Mock provider for unit tests. Deterministic, no network. */
import type { AIProvider, ChatMessage, ProviderStatus } from './types.js';
export interface MockBehavior {
    replies?: string[] | ((callIndex: number, messages: ChatMessage[], systemPrompt?: string) => string);
    available?: boolean;
    unavailableReason?: string;
    failOnCall?: Set<number>;
}
export declare class MockProvider implements AIProvider {
    readonly name: string;
    readonly transport = "mock";
    readonly model = "mock";
    /** 测试替身：无工具能力，v2 zero-tool 准入通过。 */
    readonly toolPolicy: "disabled";
    readonly calls: {
        messages: ChatMessage[];
        systemPrompt?: string;
    }[];
    private behavior;
    constructor(name?: string, behavior?: MockBehavior | string[]);
    chat(messages: ChatMessage[], systemPrompt?: string): Promise<string>;
    checkAvailability(): Promise<ProviderStatus>;
}
