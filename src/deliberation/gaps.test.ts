import { describe, it, expect } from 'vitest';
import { deliberate, type DeliberationOptions } from './protocol.js';
import { parseDecision } from './output.js';
import { MockProvider } from '../providers/mock.js';
import type { ParticipantConfig, WitanConfig } from '../config/types.js';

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
const decideJson = (opts: { gaps?: unknown; flag?: unknown; approved?: unknown[] } = {}) => {
  const body: Record<string, unknown> = {
    conclusion: '做 X',
    confidence: 'high',
    dissent: [],
    approved_actions: opts.approved ?? [{ title: '行动', detail: '做', owner: 'user', verification: '看' }],
  };
  if (opts.gaps !== undefined) body.information_gaps = opts.gaps;
  if (opts.flag !== undefined) body.gaps_block_conclusion = opts.flag;
  return `决断\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\``;
};

function scripted(decide: string): DeliberationOptions {
  return {
    createProvider: ((id: string) => {
      if (id === 'alice') {
        return new MockProvider(id, {
          replies: (i: number) => {
            if (i === 2) return verifyJson();
            return `REPLY-${id}-round${i + 1}`;
          },
        });
      }
      // carol is NOT a deliberator here (deliberators are alice+bob), so her
      // call indices are 0=summarize, 1=decide — not 2/3 as in witan.test.ts
      // where carol also deliberates.
      if (id === 'carol') {
        return new MockProvider(id, {
          replies: (i: number) => (i === 0 ? summaryJson() : decide),
        });
      }
      return new MockProvider(id, { replies: (i: number) => `REPLY-${id}-round${i + 1}` });
    }) as DeliberationOptions['createProvider'],
  };
}

describe('parseDecision information gaps', () => {
  const base = { conclusion: '做 X', confidence: 'high', dissent: [], approved_actions: [] };

  it('parses gaps with stable ids and preserves suggested_source', () => {
    const errors: string[] = [];
    const parsed = parseDecision({
      ...base,
      information_gaps: [
        { question: 'QPS 上限是多少？', why_needed: '容量方案无法取舍', suggested_source: 'docs/limits.md' },
        { question: '预算多少？', why_needed: '方案成本未知' },
      ],
      gaps_block_conclusion: true,
    }, errors);
    expect(parsed.valid).toBe(true);
    expect(parsed.informationGaps).toEqual([
      { id: 'gap-1', question: 'QPS 上限是多少？', why_needed: '容量方案无法取舍', suggested_source: 'docs/limits.md' },
      { id: 'gap-2', question: '预算多少？', why_needed: '方案成本未知' },
    ]);
    expect(parsed.gapsBlockConclusion).toBe(true);
    expect(parsed.gapErrors).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('drops malformed entries into gapErrors without failing the decision', () => {
    const errors: string[] = [];
    const parsed = parseDecision({
      ...base,
      information_gaps: [
        { question: '好的缺口', why_needed: '需要' },
        { why_needed: '缺 question' },
        'not-an-object',
        { question: '  ', why_needed: '空白 question' },
      ],
    }, errors);
    expect(parsed.valid).toBe(true);
    expect(parsed.informationGaps).toHaveLength(1);
    expect(parsed.informationGaps[0].id).toBe('gap-1');
    expect(parsed.gapErrors).toHaveLength(3);
    // Gap errors are audited separately, never in the decision's own errors.
    expect(errors).toEqual([]);
  });

  it('drops entries missing why_needed (required, not optional)', () => {
    const errors: string[] = [];
    const parsed = parseDecision({
      ...base,
      information_gaps: [
        { question: '预算多少？' },
        { question: 'QPS 上限？', why_needed: '  ' },
        { question: '好的缺口', why_needed: '需要它' },
      ],
    }, errors);
    expect(parsed.valid).toBe(true);
    expect(parsed.informationGaps).toHaveLength(1);
    expect(parsed.informationGaps[0]).toEqual({ id: 'gap-1', question: '好的缺口', why_needed: '需要它' });
    expect(parsed.gapErrors).toHaveLength(2);
    expect(parsed.gapErrors[0]).toMatch(/why_needed: expected non-empty string/);
    expect(errors).toEqual([]);
  });

  it('caps at 10 gaps and rejects a non-boolean flag', () => {
    const errors: string[] = [];
    const parsed = parseDecision({
      ...base,
      information_gaps: Array.from({ length: 12 }, (_, i) => ({ question: `缺口 ${i + 1}`, why_needed: '需要' })),
      gaps_block_conclusion: 'yes',
    }, errors);
    expect(parsed.informationGaps).toHaveLength(10);
    expect(parsed.informationGaps[9].id).toBe('gap-10');
    expect(parsed.gapsBlockConclusion).toBe(false);
    expect(parsed.gapErrors).toHaveLength(2); // cap note + flag type note
  });

  it('absent gaps default to empty and flag false', () => {
    const errors: string[] = [];
    const parsed = parseDecision(base, errors);
    expect(parsed.informationGaps).toEqual([]);
    expect(parsed.gapsBlockConclusion).toBe(false);
    expect(parsed.gapErrors).toEqual([]);
  });
});

describe('deliberation information gaps (protocol)', () => {
  it('flag true: gaps reported, actions forced empty, status partial', async () => {
    const result = await deliberate('topic', testConfig(), scripted(decideJson({
      gaps: [
        { question: 'QPS 上限是多少？', why_needed: '容量方案无法取舍', suggested_source: 'docs/limits.md' },
        { question: '预算多少？', why_needed: '方案成本未知' },
      ],
      flag: true,
    })));
    expect(result.informationGaps).toHaveLength(2);
    expect(result.informationGaps[0].id).toBe('gap-1');
    expect(result.gapsBlockConclusion).toBe(true);
    expect(result.actionItems).toEqual([]);
    expect(result.status).toBe('partial');
    expect(result.stages.find((s) => s.stage === 'decide')?.detail).toMatch(/information gaps/);
  });

  it('flag false: gaps advisory, actions and completed status preserved', async () => {
    const result = await deliberate('topic', testConfig(), scripted(decideJson({
      gaps: [{ question: 'QPS 上限是多少？', why_needed: '可更好' }],
      flag: false,
    })));
    expect(result.informationGaps).toHaveLength(1);
    expect(result.gapsBlockConclusion).toBe(false);
    expect(result.actionItems).toHaveLength(1);
    expect(result.status).toBe('completed');
  });

  it('no gaps: fields default, behavior unchanged', async () => {
    const result = await deliberate('topic', testConfig(), scripted(decideJson()));
    expect(result.informationGaps).toEqual([]);
    expect(result.gapsBlockConclusion).toBe(false);
    expect(result.actionItems).toHaveLength(1);
    expect(result.status).toBe('completed');
  });

  it('malformed gap entry: dropped and audited, decision unaffected', async () => {
    const result = await deliberate('topic', testConfig(), scripted(decideJson({
      gaps: [{ why_needed: '缺 question' }],
    })));
    expect(result.informationGaps).toEqual([]);
    expect(result.parseErrors.join(' ')).toMatch(/information_gaps\[0\]/);
    // Audited only: the decision itself stands.
    expect(result.actionItems).toHaveLength(1);
    expect(result.status).toBe('completed');
  });
});
