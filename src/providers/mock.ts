/** Mock provider for unit tests. Deterministic, no network. */
import type { AIProvider, ChatMessage, ProviderStatus } from './types.js';

export interface MockBehavior {
  replies?: string[] | ((callIndex: number, messages: ChatMessage[], systemPrompt?: string) => string);
  available?: boolean;
  unavailableReason?: string;
  failOnCall?: Set<number>;
}

export class MockProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'mock';
  readonly model = 'mock';
  /** 测试替身：无工具能力，v2 zero-tool 准入通过。 */
  readonly toolPolicy = 'disabled' as const;
  readonly calls: { messages: ChatMessage[]; systemPrompt?: string }[] = [];
  private behavior: MockBehavior;

  constructor(name = 'mock', behavior: MockBehavior | string[] = ['mock reply']) {
    this.name = name;
    this.behavior = Array.isArray(behavior) ? { replies: behavior } : behavior;
  }

  async chat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
    const callIndex = this.calls.length;
    this.calls.push({ messages, systemPrompt });
    if (this.behavior.failOnCall?.has(callIndex)) {
      throw new Error(`mock failure on call ${callIndex}`);
    }
    const replies = this.behavior.replies ?? ['mock reply'];
    if (typeof replies === 'function') return replies(callIndex, messages, systemPrompt);
    return replies[callIndex % replies.length];
  }

  async checkAvailability(): Promise<ProviderStatus> {
    if (this.behavior.available === false) {
      return { available: false, reason: this.behavior.unavailableReason ?? 'no_auth', detail: 'mock unavailable' };
    }
    return { available: true, detail: 'mock' };
  }
}
