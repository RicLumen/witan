import { describe, expect, it } from 'vitest';
import { parseActionItems, parseDecision, parseSummary, parseVerification } from './output.js';
import { deliberate } from './protocol.js';
import { MockProvider } from '../providers/mock.js';
import type { WitanConfig } from '../config/types.js';

const action = { title: 'Implement', detail: 'Make the change', owner: 'executor', verification: 'Run the check' };
const summary = { conclusion: 'Summary conclusion', candidates: [] };
const verification = { passed: true, issues: [], corrected_summary: '' };
const decision = { conclusion: 'Decision conclusion', confidence: 'high', dissent: [], approved_actions: [action] };
const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const config = (): WitanConfig => ({
  version: 1,
  participants: Object.fromEntries(['a', 's', 'v', 'd'].map((id) => [id, { transport: 'mock' }])),
  roles: { deliberators: ['a'], summarizer: 's', verifier: 'v', decider: 'd' },
  deliberation: { max_rounds: 1 },
});

describe('R08/R20 strict structured output', () => {
  it.each([undefined, null, {}, 'actions'])('rejects absent or non-array actions: %j', (raw) => {
    const errors: string[] = [];
    expect(parseActionItems(raw, errors, 'actions')).toEqual([]);
    expect(errors).toEqual([expect.stringContaining('actions: expected an array')]);
  });

  it.each(['detail', 'verification', 'title'] as const)('requires a valid %s on each action', (field) => {
    for (const value of [undefined, null, 1, {}, '', '   ']) {
      const errors: string[] = [];
      expect(parseActionItems([{ ...action, [field]: value }], errors, 'actions')).toEqual([]);
      expect(errors).toContainEqual(expect.stringContaining(`actions[0].${field}`));
    }
  });

  it('accepts explicit [] and reports excessive lists instead of truncating them', () => {
    const errors: string[] = [];
    expect(parseActionItems([], errors, 'actions')).toEqual([]);
    expect(errors).toEqual([]);
    expect(parseActionItems(Array(51).fill(action), errors, 'actions')).toEqual([]);
    expect(errors).toContainEqual(expect.stringContaining('maximum of 50'));
  });

  it.each([{ candidates: [] }, { conclusion: '', candidates: [] }, { conclusion: 'ok' }, []])(
    'rejects incomplete summaries: %j', (raw) => {
      const errors: string[] = [];
      expect(parseSummary(raw, errors).valid).toBe(false);
      expect(errors.length).toBeGreaterThan(0);
    }
  );

  it.each([undefined, null, 'here is a problem', [42], [''], [{}]])('never treats invalid issues as a pass: %j', (issues) => {
    const errors: string[] = [];
    const parsed = parseVerification({ ...verification, issues }, errors);
    expect(parsed.status).toBe('unknown');
    expect(parsed.valid).toBe(false);
    expect(parsed.issues.length).toBeGreaterThan(0);
    expect(errors).toContainEqual(expect.stringContaining('verification.issues'));
  });

  it.each([undefined, null, 'unresolved disagreement', [42], ['']])('rejects invalid dissent and withholds all actions: %j', (dissent) => {
    const errors: string[] = [];
    const parsed = parseDecision({ ...decision, dissent }, errors);
    expect(parsed.valid).toBe(false);
    expect(parsed.confidence).toBe('unknown');
    expect(parsed.approvedActions).toEqual([]);
    expect(parsed.dissent.length).toBeGreaterThan(0);
  });

  it('invalid action members invalidate the entire decision', () => {
    const errors: string[] = [];
    expect(parseDecision({ ...decision, approved_actions: [action, { title: 'bad' }] }, errors).approvedActions).toEqual([]);
    expect(errors).toContainEqual(expect.stringContaining('decision.approved_actions[1].verification'));
  });

  it.each([
    ['s', { candidates: [] }, 'summarize'],
    ['v', { passed: true, issues: '这里报告了问题' }, 'verify'],
    ['d', { confidence: 'high', dissent: '存在未解决分歧', approved_actions: [] }, 'decide'],
    ['s', { conclusion: 'summary' }, 'summarize'],
    ['d', { ...decision, approved_actions: [action, { ...action, detail: null }] }, 'decide'],
  ])('invalid %s output makes the run partial and preserves raw evidence', async (id, raw, stage) => {
    const responses: Record<string, string> = { a: 'argument', s: fenced(summary), v: fenced(verification), d: fenced(decision) };
    responses[id as string] = fenced(raw);
    const result = await deliberate('q', config(), { createProvider: (name) => new MockProvider(name, [responses[name]]) });
    expect(result.status).toBe('partial');
    expect(result.stages.find((entry) => entry.stage === stage)?.status).not.toBe('ok');
    expect(result.parseErrors.length).toBeGreaterThan(0);
    if (id === 's') {
      expect(result.actionItems).toEqual([expect.objectContaining({ title: 'Implement', owner: 'executor' })]);
      expect(result.parseErrors.some((e) => e.startsWith('summarizer'))).toBe(true);
    } else {
      expect(result.actionItems).toEqual([]);
    }
    const evidence = id === 's' ? result.summaryMarkdown : id === 'v' ? result.verification.rawText : result.decision.rawText;
    expect(evidence).toBe(fenced(raw));
  });

  it('valid empty lists and non-empty conclusions complete successfully', async () => {
    const responses: Record<string, string> = { a: 'argument', s: fenced(summary), v: fenced(verification), d: fenced(decision) };
    const result = await deliberate('q', config(), { createProvider: (id) => new MockProvider(id, [responses[id]]) });
    expect(result.status).toBe('completed');
    expect(result.actionItems).toHaveLength(1);
    expect(result.parseErrors).toEqual([]);
  });
});

it('N01: decider sees and handles issues even when corrected_summary is present', async () => {
  const marker = 'BLOCKING-ISSUE-ONLY-IN-ISSUES';
  let payload: Record<string, unknown> | undefined;
  const result = await deliberate('q', config(), {
    createProvider: (id) => new MockProvider(id, { replies: (_i, messages) => {
      if (id === 'a') return 'argument';
      if (id === 's') return fenced(summary);
      if (id === 'v') return fenced({ passed: false, issues: [marker], corrected_summary: 'CORRECTED-SUMMARY' });
      const text = messages[0].content;
      payload = JSON.parse(text.slice(text.indexOf('{\n  "verification"'))).verification;
      expect(payload).toMatchObject({ status: 'failed', issues: [marker], corrected_summary: 'CORRECTED-SUMMARY' });
      expect(payload?.raw_text).toContain(marker);
      return fenced({ ...decision, dissent: [`Unresolved: ${marker}`], approved_actions: [] });
    } }),
  });
  expect(payload).toBeDefined();
  expect(result.decision.dissent).toEqual([`Unresolved: ${marker}`]);
  expect(result.actionItems).toEqual([]);
});
