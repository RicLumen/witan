/** Mock provider for unit tests. Deterministic, no network. */
import type { AIProvider, ChatMessage, ProviderStatus } from './types.js';

export class MockProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'mock';
  readonly model = 'mock';
  private replies: string[];
  private cursor = 0;
  readonly calls: { messages: ChatMessage[]; systemPrompt?: string }[] = [];

  constructor(name = 'mock', replies: string[] = ['mock reply']) {
    this.name = name;
    this.replies = replies;
  }

  async chat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
    this.calls.push({ messages, systemPrompt });
    const reply = this.replies[this.cursor % this.replies.length];
    this.cursor++;
    return reply;
  }

  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
}
