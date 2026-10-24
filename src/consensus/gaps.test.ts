import { describe, it, expect } from 'vitest';
import { aggregateConfirmationGaps } from './host.js';
import type { InformationGap } from '../deliberation/output.js';

const gap = (id: string, question: string, why_needed = '需要它'): InformationGap => ({ id, question, why_needed });

describe('aggregateConfirmationGaps', () => {
  it('unions voters in first-seen order with fresh ids', () => {
    const out = aggregateConfirmationGaps([
      { gaps: [gap('gap-1', 'Q1'), gap('gap-2', 'Q2')], block: false },
      { gaps: [gap('gap-1', 'Q3', '需要')], block: false },
    ]);
    expect(out.gaps).toEqual([
      { id: 'gap-1', question: 'Q1', why_needed: '需要它' },
      { id: 'gap-2', question: 'Q2', why_needed: '需要它' },
      { id: 'gap-3', question: 'Q3', why_needed: '需要' },
    ]);
    expect(out.block).toBe(false);
    expect(out.truncated).toBe(false);
  });

  it('dedups by trimmed question, keeping the first occurrence', () => {
    const out = aggregateConfirmationGaps([
      { gaps: [gap('gap-1', 'Q1', '先到')], block: false },
      { gaps: [gap('gap-1', '  Q1  ', '后到')], block: false },
    ]);
    expect(out.gaps).toHaveLength(1);
    expect(out.gaps[0].why_needed).toBe('先到');
  });

  it('caps at 10 and reports truncation', () => {
    const many = Array.from({ length: 12 }, (_, i) => gap(`gap-${i + 1}`, `Q${i + 1}`));
    const out = aggregateConfirmationGaps([{ gaps: many, block: false }]);
    expect(out.gaps).toHaveLength(10);
    expect(out.gaps[9].id).toBe('gap-10');
    expect(out.truncated).toBe(true);
  });

  it('flag is the OR across voters', () => {
    expect(aggregateConfirmationGaps([
      { gaps: [], block: false },
      { gaps: [], block: true },
    ]).block).toBe(true);
    expect(aggregateConfirmationGaps([
      { gaps: [], block: false },
      { gaps: [], block: false },
    ]).block).toBe(false);
  });

  it('empty input yields empty gaps and no truncation', () => {
    expect(aggregateConfirmationGaps([])).toEqual({ gaps: [], block: false, truncated: false });
  });
});
