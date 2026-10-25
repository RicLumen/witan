import { describe, it, expect } from 'vitest';
import { MockProvider } from '../providers/mock.js';
import { DECIDER_PROMPT } from '../deliberation/prompts.js';
import type { WitanConfig } from '../config/types.js';
import { runTuningGrid, validateTasks } from './runner.js';
import type { TuningTask } from './types.js';

function baseConfig(): WitanConfig {
  return {
    version: 1,
    participants: { alice: { transport: 'mock' }, bob: { transport: 'mock' } },
    roles: { deliberators: ['alice', 'bob'], decider: 'bob', summarizer: 'bob', verifier: 'alice' },
    deliberation: { max_rounds: 1 },
  };
}

const parisTask: TuningTask = {
  id: 'fact-001',
  topic: '请给出答案并说明理由：法国的首都是哪里？',
  mustContain: ['巴黎'],
  mustNotContain: ['伦敦'],
};

const arithTask: TuningTask = {
  id: 'arith-001',
  topic: '请给出答案并说明理由：三个连续整数之和是 96，中间那个数是多少？',
  mustContain: ['32'],
};

describe('tuning runner', () => {
  it('runs the grid and scores via the checker', async () => {
    // Decider mock answers from the topic embedded in the decide prompt:
    // Paris correct, arithmetic wrong (off by one) — accuracy 0.5.
    const deciderReply = (topic: string): string => {
      const conclusion = topic.includes('法国')
        ? '法国的首都是巴黎。'
        : '中间那个数是 31。';
      return `\`\`\`json\n${JSON.stringify({ conclusion, confidence: 'high', dissent: [], approved_actions: [] })}\n\`\`\``;
    };
    const createProvider = (id: string) => {
      const mock = new MockProvider(id);
      const base = mock.chat.bind(mock);
      mock.chat = async (messages, systemPrompt) => {
        if (systemPrompt === DECIDER_PROMPT) {
          const text = messages.map((m) => m.content).join('\n');
          const m = text.match(/研讨话题：([^\n]+)/);
          return deciderReply(m?.[1] ?? '');
        }
        return base(messages, systemPrompt);
      };
      return mock;
    };
    const report = await runTuningGrid({
      tasks: [parisTask, arithTask],
      grid: { maxRounds: [1], efforts: [undefined] },
      baseConfig: baseConfig(),
      createProvider,
      corpusVersion: 'test-v1',
    });
    expect(report.cells).toHaveLength(1);
    const cell = report.cells[0];
    expect(cell.taskCount).toBe(2);
    expect(cell.accuracy).toBe(0.5);
    const paris = cell.rows.find((r) => r.taskId === 'fact-001')!;
    expect(paris.correct).toBe(true);
    expect(paris.matched).toEqual(['巴黎']);
    expect(paris.callsMade).toBe(5);
    expect(paris.estimatedTokens).toBeGreaterThan(0);
    const arith = cell.rows.find((r) => r.taskId === 'arith-001')!;
    expect(arith.correct).toBe(false);
    expect(arith.missed).toEqual(['32']);
    expect(arith.forbiddenHit).toEqual([]);
    expect(report.observations.length).toBeGreaterThan(0);
    expect(report.observations.at(-1)).toMatch('另行走兼容性决策');
  }, 60000);

  it('plain mocks score zero but still produce full rows', async () => {
    const report = await runTuningGrid({
      tasks: [parisTask],
      grid: { maxRounds: [1, 2], efforts: [undefined, 'high'] },
      baseConfig: baseConfig(),
      createProvider: (id) => new MockProvider(id),
      corpusVersion: 'test-v1',
    });
    expect(report.cells).toHaveLength(4);
    for (const cell of report.cells) {
      expect(cell.accuracy).toBe(0);
      expect(cell.rows).toHaveLength(1);
      expect(cell.rows[0].callsMade).toBeGreaterThan(0);
      expect(cell.rows[0].estimatedTokens).toBeGreaterThan(0);
    }
  }, 60000);

  it('validates tasks fail-fast', () => {
    expect(() => validateTasks([{ id: 'x', topic: 't', mustContain: [] }])).toThrow('empty mustContain');
    expect(() =>
      validateTasks([
        { id: 'x', topic: 't', mustContain: ['a'] },
        { id: 'x', topic: 't', mustContain: ['b'] },
      ]),
    ).toThrow('duplicate id');
    expect(() => validateTasks([{ id: 'x', topic: 't', mustContain: ['   '] }])).toThrow('blank keyword');
    expect(() => validateTasks([{ id: 'x', topic: 't', mustContain: ['a'], mustNotContain: [' '] }])).toThrow('blank keyword');
  });

  it('provider-init failure becomes an honest error row, not fabricated metrics', async () => {
    const report = await runTuningGrid({
      tasks: [parisTask],
      grid: { maxRounds: [1], efforts: [undefined] },
      baseConfig: baseConfig(),
      createProvider: () => {
        throw new Error('no provider here');
      },
      corpusVersion: 'test-v1',
    });
    const row = report.cells[0].rows[0];
    expect(row.status).toBe('error');
    expect(row.correct).toBe(false);
    expect(row.callsMade).toBe(0);
    expect(row.parseErrorCount).toBe(0);
    expect(row.error).toMatch('no provider here');
    // Error rows carry no parse observation: excluded from the denominator.
    expect(report.cells[0].parseErrorRate).toBe(0);
    expect(report.cells[0].blockedRate).toBe(1);
  }, 60000);
});
