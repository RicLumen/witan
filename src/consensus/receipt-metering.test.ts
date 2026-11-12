/**
 * S1 receipt ledger: meteredCall records receipt fields on AttemptUsage
 * and settles from reported usage when the receipt reports it.
 */
import { describe, expect, it } from 'vitest';
import { AuditLedger } from './audit.js';
import { CallBudget, TokenBudget, estimateTokens, meteredCall, type CallClass, type MeteringCtx } from './metering.js';
import type { AIProvider, ChatMessage, ProviderCallOptions, ProviderReply, ProviderStatus } from '../providers/types.js';
import { GatewayUpstreamError } from '../providers/api/gateway.js';
import { ResponsesCallError } from '../providers/api/openai-responses.js';
import { IncompleteGenerationError } from '../providers/api/stop-reason.js';

const ctx = (): MeteringCtx => ({
  calls: new CallBudget({ phase1: 5 } as Record<CallClass, number>),
  tokens: new TokenBudget(1_000_000),
  usage: [],
  audit: new AuditLedger(),
  parseErrors: [],
});

class ReportedProvider implements AIProvider {
  readonly name = 'p1';
  readonly transport = 'mock';
  readonly model = 'req-model';
  readonly toolPolicy = 'disabled' as const;
  async chat(): Promise<string> {
    return 'reported reply';
  }
  async chatWithReceipt(): Promise<ProviderReply> {
    return {
      text: 'reported reply',
      receipt: {
        requestedModel: 'req-model',
        reportedModel: 'served-model',
        usage: { input: 11, output: 7, cached: 2, reasoning: 3, basis: 'reported' },
        responseId: 'resp-1',
        source: 'direct',
        upstreamReported: false,
      },
    };
  }
  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
}

class PlainProvider implements AIProvider {
  readonly name = 'p1';
  readonly transport = 'mock';
  readonly model = 'plain-model';
  readonly toolPolicy = 'disabled' as const;
  async chat(): Promise<string> {
    return 'mock reply';
  }
  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
}

describe('meteredCall receipt recording', () => {
  it('settles from reported usage and records both model columns', async () => {
    const c = ctx();
    const text = await meteredCall(c, 'phase1', 'p1', new ReportedProvider(), 'hello', 'phase1:p1', {
      connectionRef: 'conn-1',
    });
    expect(text).toBe('reported reply');
    expect(c.usage).toHaveLength(1);
    const u = c.usage[0];
    expect(u.attemptId).toBeTruthy();
    expect(u.connectionRef).toBe('conn-1');
    expect(u.requestedModel).toBe('req-model');
    expect(u.reportedModel).toBe('served-model');
    expect(u.reportedInputTokens).toBe(11);
    expect(u.reportedOutputTokens).toBe(7);
    expect(u.outputTokens).toBe(7);
    expect(u.usageSource).toBe('reported');
    expect(u.gatewayVisibility).toBe('direct');
    expect(u.upstreamReported).toBe(false);
    expect(u.settled).toBe(11 + 7);
    expect(u.ok).toBe(true);
  });

  it('caps visible output and still bills reasoning tokens', async () => {
    const c = ctx();
    const provider: AIProvider = {
      name: 'deepseek',
      transport: 'gateway',
      model: 'deepseek-flash',
      toolPolicy: 'disabled',
      async chat() { return ''; },
      async chatWithReceipt(): Promise<ProviderReply> {
        return {
          text: '可见回答，短于帽',
          receipt: {
            requestedModel: 'deepseek-flash',
            reportedModel: 'deepseek-flash',
            usage: { input: 400, output: 3557, reasoning: 2826, basis: 'reported' },
            source: 'gateway',
          },
        };
      },
      async checkAvailability(): Promise<ProviderStatus> {
        return { available: true, detail: 'mock' };
      },
    };
    const text = await meteredCall(c, 'phase1', 'deepseek', provider, 'hello', 'phase1:deepseek');
    expect(text).toBe('可见回答，短于帽');
    const u = c.usage[0];
    expect(u.ok).toBe(true);
    expect(u.outputTokens).toBe(3557);
    expect(u.reportedReasoningTokens).toBe(2826);
    expect(u.settled).toBe(400 + 3557);
    expect(c.parseErrors).toEqual([]);

    const over = ctx();
    const fat: AIProvider = {
      ...provider,
      async chatWithReceipt(): Promise<ProviderReply> {
        return {
          text: '仍然太长',
          receipt: {
            requestedModel: 'deepseek-flash',
            reportedModel: 'deepseek-flash',
            usage: { input: 10, output: 2000, reasoning: 100, basis: 'reported' },
            source: 'gateway',
          },
        };
      },
    };
    expect(await meteredCall(over, 'phase1', 'deepseek', fat, 'hello', 'phase1:deepseek')).toBeNull();
    expect(over.usage[0].ok).toBe(false);
    expect(over.usage[0].outputTokens).toBe(2000);
    expect(over.usage[0].settled).toBe(10 + 2000);
    expect(over.parseErrors.join()).toContain('exceeded class cap');
  });

  it('falls back to estimates when the receipt reports nothing', async () => {
    const c = ctx();
    const text = await meteredCall(c, 'phase1', 'p1', new PlainProvider(), 'hello', 'phase1:p1');
    expect(text).toBe('mock reply');
    const u = c.usage[0];
    expect(u.requestedModel).toBe('plain-model');
    expect(u.reportedModel).toBeNull();
    expect(u.reportedInputTokens).toBeUndefined();
    expect(u.usageSource).toBe('estimated');
    expect(u.gatewayVisibility).toBe('unknown');
    expect(u.outputTokens).toBe(estimateTokens('mock reply'));
    expect(u.settled).toBe(estimateTokens('hello') + estimateTokens('mock reply'));
  });

  it.each(['token_limit', 'FAILED', 'INCOMPLETE', 'NO_OUTPUT'] as const)('settles reported usage from a truncated completion and still returns null (%s)', async (code) => {
    const c = ctx();
    const partial = 'TRUNCATED_PARTIAL_ANSWER';
    const provider: AIProvider = {
      name: 'p1',
      transport: 'openai-compatible',
      model: 'm',
      async chat(): Promise<string> {
        throw new Error('chat should not be called');
      },
      async chatWithReceipt(): Promise<ProviderReply> {
        const receipt = {
          requestedModel: 'm',
          reportedModel: 'served',
          usage: { input: 11, output: 90, basis: 'reported' },
          source: 'direct',
        } as const;
        throw code === 'token_limit'
          ? new IncompleteGenerationError('openai-compatible', 'token_limit', 'length', receipt)
          : new ResponsesCallError(code, 'response failed', { receipt });
      },
      async checkAvailability(): Promise<ProviderStatus> {
        return { available: true, detail: 'mock' };
      },
    };
    const text = await meteredCall(c, 'phase1', 'p1', provider, 'hello', 'phase1:p1');
    expect(text).toBeNull();
    const u = c.usage[0];
    expect(u.ok).toBe(false);
    expect(u.reportedInputTokens).toBe(11);
    expect(u.reportedOutputTokens).toBe(90);
    expect(u.outputTokens).toBe(90);
    expect(u.settled).toBe(11 + 90);
    expect(u.usageSource).toBe('reported');
    expect(u.note).not.toContain(partial);
    expect(c.parseErrors.join('\n')).not.toContain(partial);
  });

  it('marks failed attempts unknown without fabricating a receipt', async () => {
    const c = ctx();
    const failing: AIProvider = {
      name: 'p1',
      transport: 'mock',
      model: 'm',
      async chat(): Promise<string> {
        throw new Error('boom');
      },
      async checkAvailability(): Promise<ProviderStatus> {
        return { available: true, detail: 'mock' };
      },
    };
    const text = await meteredCall(c, 'phase1', 'p1', failing, 'hello', 'phase1:p1');
    expect(text).toBeNull();
    const u = c.usage[0];
    expect(u.ok).toBe(false);
    expect(u.usageSource).toBe('unknown');
    expect(u.gatewayVisibility).toBe('unknown');
    expect(u.reportedModel).toBeUndefined();
  });

  it('passes restrictedRead options through to chatWithReceipt', async () => {
    const c = ctx();
    const seen: ProviderCallOptions[] = [];
    const provider: AIProvider = {
      name: 'p1',
      transport: 'mock',
      model: 'm',
      async chat(): Promise<string> {
        return 'x';
      },
      async chatWithReceipt(_m: ChatMessage[], _s?: string, o?: ProviderCallOptions): Promise<ProviderReply> {
        seen.push(o ?? {});
        return { text: 'x', receipt: { requestedModel: 'm', reportedModel: null, usage: { basis: 'unknown' }, source: 'unknown' } };
      },
      async checkAvailability(): Promise<ProviderStatus> {
        return { available: true, detail: 'mock' };
      },
    };
    await meteredCall(c, 'phase1', 'p1', provider, 'hello', 'phase1:p1', {
      docs: [{ name: 'brief.md', content: 'DOC' }],
      phase: 'phase1',
    });
    expect(seen[0].restrictedRead?.docs).toEqual([{ name: 'brief.md', content: 'DOC' }]);
    expect(seen[0].restrictedRead?.phase).toBe('phase1');
  });

  it('assigns deterministic attemptIds per call identity + dispatch ordinal', async () => {
    const c = ctx();
    const provider = new PlainProvider();
    await meteredCall(c, 'phase1', 'p1', provider, 'hello', 'phase1:p1');
    await meteredCall(c, 'phase1', 'p1', provider, 'hello', 'phase1:p1');
    expect(c.usage.map((u) => u.attemptId)).toEqual(['phase1:p1:phase1:p1#1', 'phase1:p1:phase1:p1#2']);
    // A fresh run reproduces the same IDs for the same call identities.
    const c2 = ctx();
    await meteredCall(c2, 'phase1', 'p1', provider, 'hello', 'phase1:p1');
    expect(c2.usage[0].attemptId).toBe('phase1:p1:phase1:p1#1');
  });
});

describe('meteredCall upstream attempts (round-2 fix)', () => {
  class ReplayProvider implements AIProvider {
    readonly name = 'p1';
    readonly transport = 'gateway';
    readonly model = 'm';
    readonly toolPolicy = 'disabled' as const;
    async chat(): Promise<string> { return 'ok'; }
    async chatWithReceipt(): Promise<ProviderReply> {
      return {
        text: 'ok',
        receipt: {
          requestedModel: 'm', reportedModel: 'm',
          usage: { input: 5, output: 3, basis: 'reported' },
          source: 'gateway', attempts: 2,
        },
      };
    }
    async checkAvailability(): Promise<ProviderStatus> { return { available: true }; }
  }

  class FailingGatewayProvider implements AIProvider {
    readonly name = 'p1';
    readonly transport = 'gateway';
    readonly model = 'm';
    readonly toolPolicy = 'disabled' as const;
    async chat(): Promise<string> { throw new GatewayUpstreamError(401, 2); }
    async checkAvailability(): Promise<ProviderStatus> { return { available: true }; }
  }

  it('records receipt attempts on success', async () => {
    const c = ctx();
    const text = await meteredCall(c, 'phase1', 'p1', new ReplayProvider(), 'hello', 'phase1:p1');
    expect(text).toBe('ok');
    expect(c.usage).toHaveLength(1);
    expect(c.usage[0].upstreamAttempts).toBe(2);
    expect(c.usage[0].ok).toBe(true);
  });

  it('records error attempts on gateway failure', async () => {
    const c = ctx();
    const text = await meteredCall(c, 'phase1', 'p1', new FailingGatewayProvider(), 'hello', 'phase1:p1');
    expect(text).toBeNull();
    expect(c.usage).toHaveLength(1);
    expect(c.usage[0].upstreamAttempts).toBe(2);
    expect(c.usage[0].ok).toBe(false);
  });
});

describe('meteredCall 回执分项与混合口径（S1 round-1 P2-2/P2-3）', () => {
  class ReceiptProvider implements AIProvider {
    readonly name = 'p1';
    readonly transport = 'mock';
    readonly model = 'req-model';
    readonly toolPolicy = 'disabled' as const;
    constructor(private readonly receipt: ProviderReply['receipt']) {}
    async chat(): Promise<string> {
      return 'r';
    }
    async chatWithReceipt(): Promise<ProviderReply> {
      return { text: 'partial reply', receipt: this.receipt };
    }
    async checkAvailability(): Promise<ProviderStatus> {
      return { available: true, detail: 'mock' };
    }
  }
  it('仅一侧上报 → mixed，另一侧估算，且 reported* 只含有效分项', async () => {
    const c = ctx();
    await meteredCall(c, 'phase1', 'p1', new ReceiptProvider({
      requestedModel: 'req-model', reportedModel: 'served-model',
      usage: { input: 11, basis: 'reported' }, source: 'direct',
    }), 'hello', 'phase1:p1');
    const u = c.usage[0];
    expect(u.usageSource).toBe('mixed');
    expect(u.reportedInputTokens).toBe(11);
    expect(u.reportedOutputTokens).toBeUndefined();
    expect(u.outputTokens).toBe(estimateTokens('partial reply'));
    expect(u.settled).toBe(11 + estimateTokens('partial reply'));
  });
  it('非法上报数值（负数 / NaN）不进预算，整笔回落估算并审计', async () => {
    const c = ctx();
    await meteredCall(c, 'phase1', 'p1', new ReceiptProvider({
      requestedModel: 'req-model', reportedModel: 'served-model',
      usage: { input: -5, output: Number.NaN, basis: 'reported' }, source: 'direct',
    }), 'hello', 'phase1:p1');
    const u = c.usage[0];
    expect(u.usageSource).toBe('estimated');
    expect(u.reportedInputTokens).toBeUndefined();
    expect(u.reportedOutputTokens).toBeUndefined();
    expect(u.settled).toBe(estimateTokens('hello') + estimateTokens('partial reply'));
    const kinds = c.audit.snapshot().events.map((e) => e.kind);
    expect(kinds).toContain('receipt_usage_invalid');
  });
  it('缓存 / 推理分项与响应标识透传到 AttemptUsage', async () => {
    const c = ctx();
    await meteredCall(c, 'phase1', 'p1', new ReportedProvider(), 'hello', 'phase1:p1');
    const u = c.usage[0];
    expect(u.reportedCachedTokens).toBe(2);
    expect(u.reportedReasoningTokens).toBe(3);
    expect(u.responseId).toBe('resp-1');
  });
});
