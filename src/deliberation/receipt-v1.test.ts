/**
 * S1 v1 receipt capture: every v1 stage's settling attempt lands its
 * receipt on the result (rounds, summary, verification, decision),
 * survives checkpoint emission, and renders through the shared
 * receipt helpers (two columns, mismatch flag, provenance labels).
 */
import { describe, expect, it } from 'vitest';
import { deliberate, type DeliberationOptions } from './protocol.js';
import { collectV1Receipts, formatReceipt } from './output.js';
import { MockProvider } from '../providers/mock.js';
import { ResponsesCallError } from '../providers/api/openai-responses.js';
import { IncompleteGenerationError } from '../providers/api/stop-reason.js';
import type { AIProvider, ProviderReply, ProviderStatus } from '../providers/types.js';
import type { WitanConfig } from '../config/types.js';
import type { Checkpoint } from './checkpoint.js';

function testConfig(): WitanConfig {
  return {
    version: 1,
    participants: {
      'alice': { transport: 'mock' },
      'bob': { transport: 'mock' },
      'carol': { transport: 'mock' },
    },
    roles: {
      deliberators: ['alice', 'bob'],
      decider: 'carol',
      summarizer: 'carol',
      verifier: 'alice',
    },
    deliberation: { max_rounds: 2 },
  };
}

const summaryJson = () =>
  `总结文本\n\`\`\`json\n${JSON.stringify({ conclusion: '总结结论', candidates: [] })}\n\`\`\``;
const verifyJson = () =>
  `核验意见\n\`\`\`json\n${JSON.stringify({ passed: true, issues: [], corrected_summary: '' })}\n\`\`\``;
const decideJson = () =>
  `决断\n\`\`\`json\n${JSON.stringify({
    conclusion: '做 X',
    confidence: 'high',
    dissent: [],
    approved_actions: [{ title: '行动', detail: '做', owner: 'user', verification: '看' }],
  })}\n\`\`\``;

/** Alice reports a real receipt; bob/carol are plain mocks (synthesized unknown). */
class ReportingAlice implements AIProvider {
  readonly name = 'alice';
  readonly transport = 'mock';
  readonly model = 'alice-req';
  readonly toolPolicy = 'disabled' as const;
  private calls = 0;
  async chat(): Promise<string> {
    return (await this.chatWithReceipt()).text;
  }
  async chatWithReceipt(): Promise<ProviderReply> {
    const i = this.calls++;
    const text = i === 2 ? verifyJson() : `REPLY-alice-round${i + 1}`;
    return {
      text,
      receipt: {
        requestedModel: 'alice-req',
        reportedModel: 'served-alice',
        usage: { input: 20, output: 10, basis: 'reported' },
        responseId: `resp-alice-${i}`,
        source: 'direct',
      },
    };
  }
  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
}

function scripted(): DeliberationOptions {
  return {
    createProvider: ((id: string) => {
      if (id === 'alice') return new ReportingAlice();
      if (id === 'carol') {
        return new MockProvider(id, {
          replies: (i: number) => (i === 0 ? summaryJson() : decideJson()),
        });
      }
      return new MockProvider(id, { replies: (i: number) => `REPLY-${id}-round${i + 1}` });
    }) as DeliberationOptions['createProvider'],
  };
}

describe('v1 receipt capture', () => {
  it('records receipts on rounds, summary, verification and decision', async () => {
    const result = await deliberate('test topic', testConfig(), scripted());
    expect(result.status).toBe('completed');
    expect(result.summarizer).toBe('carol');
    // Deliberators: alice reports, bob synthesizes unknown.
    const aliceRound = result.rounds[0].responses.find((r) => r.participant === 'alice')!;
    expect(aliceRound.receipt?.requestedModel).toBe('alice-req');
    expect(aliceRound.receipt?.reportedModel).toBe('served-alice');
    expect(aliceRound.receipt?.usage).toEqual({ input: 20, output: 10, basis: 'reported' });
    expect(aliceRound.receipt?.source).toBe('direct');
    const bobRound = result.rounds[0].responses.find((r) => r.participant === 'bob')!;
    expect(bobRound.receipt?.requestedModel).toBe('mock');
    expect(bobRound.receipt?.reportedModel).toBeNull();
    expect(bobRound.receipt?.usage.basis).toBe('unknown');
    // Single-call stages.
    expect(result.verification.receipt?.reportedModel).toBe('served-alice');
    expect(result.decision.receipt?.requestedModel).toBe('mock');
    expect(result.decision.receipt?.reportedModel).toBeNull();
    expect(result.summaryReceipt?.requestedModel).toBe('mock');
    expect(result.summaryReceipt?.usage.basis).toBe('unknown');
  });

  it('emits receipts into checkpoints', async () => {
    const states: { phase: string; state: Checkpoint['state'] }[] = [];
    const opts = scripted();
    const result = await deliberate('test topic', testConfig(), {
      ...opts,
      checkpointJobId: 'job-1',
      onCheckpoint: (cp: Checkpoint) => { states.push({ phase: cp.phase, state: cp.state }); },
    });
    expect(result.status).toBe('completed');
    const summarize = states.find((s) => s.phase === 'summarize')!;
    expect(summarize).toBeDefined();
    const v1state = summarize.state as { summaryReceipt?: { requestedModel?: string }; verification?: { receipt?: { reportedModel?: string | null } } | null };
    expect(v1state.summaryReceipt?.requestedModel).toBe('mock');
    const verify = states.find((s) => s.phase === 'verify')!;
    expect((verify.state as typeof v1state).verification?.receipt?.reportedModel).toBe('served-alice');
  });

  it('collects a ledger with mismatch flags and provenance labels', async () => {
    const result = await deliberate('test topic', testConfig(), scripted());
    const entries = collectV1Receipts(result);
    const aliceEntry = entries.find((e) => e.participant === 'alice' && e.stage === 'round:1')!;
    expect(aliceEntry.mismatch).toBe(true);
    expect(aliceEntry.reportedModel).toBe('served-alice');
    expect(aliceEntry.usageLabel).toBe('直连报告');
    expect(aliceEntry.receiptUnreported).toBe(false);
    expect(aliceEntry.upstreamUnreported).toBe(false);
    expect(aliceEntry.upstreamReportUnknown).toBe(false);
    const bobEntry = entries.find((e) => e.participant === 'bob')!;
    expect(bobEntry.mismatch).toBe(false);
    expect(bobEntry.reportedModel).toBeNull();
    expect(bobEntry.usageLabel).toBe('未知');
    expect(bobEntry.receiptUnreported).toBe(true);
    expect(bobEntry.upstreamUnreported).toBe(false);
    expect(bobEntry.upstreamReportUnknown).toBe(false);
    expect(entries.some((e) => e.stage === 'summarize')).toBe(true);
    expect(entries.some((e) => e.stage === 'verify')).toBe(true);
    expect(entries.some((e) => e.stage === 'decide')).toBe(true);
  });

  it.each(['token_limit', 'FAILED', 'INCOMPLETE', 'NO_OUTPUT'] as const)('keeps a truncated attempt receipt and leaves the partial text out of the result (%s)', async (code) => {
    const partial = 'TRUNCATED_PARTIAL_ANSWER';
    const config = testConfig();
    config.roles = { deliberators: ['alice'], decider: 'alice', summarizer: 'alice', verifier: 'alice' };
    config.participants = { alice: { transport: 'mock' } };
    config.deliberation = { max_rounds: 1 };
    const result = await deliberate('topic', config, {
      createProvider: () => ({
        name: 'alice',
        transport: 'mock',
        model: 'alice-req',
        toolPolicy: 'disabled' as const,
        async chat() { return ''; },
        async chatWithReceipt(): Promise<ProviderReply> {
          const receipt = {
            requestedModel: 'alice-req',
            reportedModel: 'served-alice',
            usage: { input: 4, output: 80, basis: 'reported' },
            source: 'direct',
          } as const;
          throw code === 'token_limit'
            ? new IncompleteGenerationError('openai-compatible', 'token_limit', 'length', receipt)
            : new ResponsesCallError(code, 'response failed', { receipt });
        },
        async checkAvailability(): Promise<ProviderStatus> {
          return { available: true, detail: 'mock' };
        },
      }),
    });
    const response = result.rounds[0].responses[0];
    expect(response.ok).toBe(false);
    expect(response.text).toBeUndefined();
    expect(response.receipt?.usage).toEqual({ input: 4, output: 80, basis: 'reported' });
    expect(collectV1Receipts(result).some((e) => e.usage.output === 80)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(partial);
  });

  it('formats receipts with mismatch flags and never renders unknown as zero', () => {
    const reported = formatReceipt('round 1 alice', {
      requestedModel: 'alice-req',
      reportedModel: 'served-alice',
      usage: { input: 20, output: 10, basis: 'reported' },
      source: 'direct',
    })!;
    expect(reported).toContain('请求 alice-req / 回执 served-alice');
    expect(reported).toContain('不一致');
    expect(reported).toContain('输入 20 / 输出 10');
    expect(reported).toContain('直连报告');
    expect(reported).not.toContain('来源未知');
    const unknown = formatReceipt('round 1 bob', {
      requestedModel: 'mock',
      reportedModel: null,
      usage: { basis: 'unknown' },
      source: 'unknown',
    })!;
    expect(unknown).toContain('回执未报');
    expect(unknown).toContain('用量未知');
    expect(unknown).not.toContain(' 0');
    const reportedUnknown = formatReceipt('direct-unknown', {
      requestedModel: 'deepseek-flash',
      reportedModel: 'deepseek-flash',
      usage: { input: 12, output: 34, basis: 'reported' },
      source: 'unknown',
    })!;
    expect(reportedUnknown).toContain('来源未知');
    expect(reportedUnknown).not.toContain('直连报告');
    expect(reportedUnknown).not.toContain('网关报告');
    expect(formatReceipt('x', undefined)).toBeNull();
    const missing = {
      requestedModel: 'mock',
      reportedModel: null,
      usage: { basis: 'unknown' as const },
      source: 'gateway' as const,
    };
    formatReceipt('round 1 bob', missing);
    expect(missing.reportedModel).toBeNull();
  });

  it('does not treat a matching reported model as proof of no fallback', () => {
    const receipt = {
      requestedModel: 'gpt',
      reportedModel: 'gpt',
      usage: { input: 1, output: 2, basis: 'reported' as const },
      source: 'gateway' as const,
    };
    const line = formatReceipt('round 1 alice', receipt)!;
    expect(line).toContain('请求 gpt / 回执 gpt');
    expect(line).not.toContain('不一致');
    expect(line).toContain('网关报告');
    expect(line).toContain('上游是否报告未知');
    expect(line).not.toMatch(/已证实|无 fallback|换模型|上游已报/);
    expect(line).not.toContain('上游未报');
    expect(receipt.reportedModel).toBe('gpt');
  });

  it('keeps 回执未报, 上游未报, and 上游是否报告未知 as separate labels', () => {
    const both = formatReceipt('a', {
      requestedModel: 'm',
      reportedModel: null,
      usage: { basis: 'unknown' },
      source: 'gateway',
      upstreamReported: false,
    })!;
    expect(both).toContain('回执未报');
    expect(both).toContain('上游未报');
    expect(both).not.toContain('上游是否报告未知');

    const unknown = formatReceipt('b', {
      requestedModel: 'gpt',
      reportedModel: 'gpt',
      usage: { input: 1, output: 2, basis: 'reported' },
      source: 'gateway',
    })!;
    expect(unknown).toContain('上游是否报告未知');
    expect(unknown).not.toContain('回执未报');
    expect(unknown).not.toContain('上游未报');
    expect(unknown).not.toMatch(/上游已报|已证实/);

    const proved = formatReceipt('c', {
      requestedModel: 'gpt',
      reportedModel: 'served',
      usage: { input: 1, output: 2, basis: 'reported' },
      source: 'gateway',
      upstreamReported: true,
    })!;
    expect(proved).toContain('不一致');
    expect(proved).not.toContain('上游是否报告未知');
    expect(proved).not.toContain('上游未报');
    expect(proved).not.toContain('回执未报');
    expect(proved).not.toContain('上游已报');
  });

  it('renders cached / reasoning breakdowns when the receipt reports them（S1 round-1 P2-2）', () => {
    const line = formatReceipt('round 1 alice', {
      requestedModel: 'alice-req',
      reportedModel: 'alice-req',
      usage: { input: 20, output: 10, cached: 3, reasoning: 2, basis: 'reported' },
      source: 'direct',
    })!;
    expect(line).toContain('输入 20 / 输出 10 / 缓存 3 / 推理 2');
  });
});
