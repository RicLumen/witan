import { describe, it, expect } from 'vitest';
import { buildObservations, renderReportMarkdown } from './report.js';
import type { TuningCell, TuningReport } from './types.js';

function cell(maxRounds: number, effort: string | undefined, accuracy: number, meanTokens: number): TuningCell {
  return {
    maxRounds,
    effort,
    taskCount: 2,
    accuracy,
    verificationPassedRate: 0,
    parseErrorRate: 0,
    blockedRate: 0,
    actionItemsEmptyRate: 0,
    meanCallsMade: 5,
    totalCallsMade: 10,
    meanEstimatedTokens: meanTokens,
    totalEstimatedTokens: meanTokens * 2,
    meanWallMs: 100,
    rows: [],
  };
}

describe('tuning report', () => {
  it('builds observations and renders markdown with the red line', () => {
    const cells = [cell(1, undefined, 0.5, 1000), cell(2, 'high', 1, 3000)];
    const observations = buildObservations(cells);
    expect(observations[0]).toMatch('最佳 accuracy');
    expect(observations.at(-1)).toMatch('另行走兼容性决策');
    const report: TuningReport = {
      generatedAt: '2026-10-25T00:00:00.000Z',
      corpusVersion: 'test-v1',
      witanVersion: 'dev',
      grid: { maxRounds: [1, 2], efforts: [undefined, 'high'] },
      roster: ['alice', 'bob'],
      models: { alice: 'mock', bob: 'mock' },
      cells,
      observations,
    };
    const md = renderReportMarkdown(report);
    expect(md).toMatch('| 1 | (默认) | 50.0% |');
    expect(md).toMatch('| 2 | high | 100.0% |');
    expect(md).toMatch('字符估算（chars/4），不是账单口径');
    expect(md).toMatch('## 观测与建议');
  });

  it('empty cells → placeholder observation', () => {
    expect(buildObservations([])).toEqual(['暂无格点数据。']);
  });
});
