import { describe, it, expect } from 'vitest';
import { checkTask, normalizeText } from './checker.js';
import type { TuningTask } from './types.js';

const task: TuningTask = {
  id: 't1',
  topic: 'x',
  mustContain: ['巴黎', '法国'],
  mustNotContain: ['伦敦'],
};

describe('checker', () => {
  it('normalizes case and whitespace', () => {
    expect(normalizeText('  鸡 6 只 ')).toBe('鸡6只');
    expect(normalizeText('H2O')).toBe('h2o');
  });

  it('all mustContain hit and no forbidden hit → correct', () => {
    const out = checkTask('结论：法国的首都是巴黎。', task);
    expect(out.correct).toBe(true);
    expect(out.matched).toEqual(['巴黎', '法国']);
    expect(out.missed).toEqual([]);
    expect(out.forbiddenHit).toEqual([]);
  });

  it('a missed key → incorrect', () => {
    const out = checkTask('结论：首都是巴黎。', task);
    expect(out.correct).toBe(false);
    expect(out.missed).toEqual(['法国']);
  });

  it('a forbidden hit → incorrect even when all keys hit', () => {
    const out = checkTask('结论：法国的首都是巴黎，不是伦敦。', task);
    expect(out.correct).toBe(false);
    expect(out.forbiddenHit).toEqual(['伦敦']);
  });

  it('empty mustContain → incorrect (fail-closed)', () => {
    const out = checkTask('anything', { id: 't0', topic: 'x', mustContain: [] });
    expect(out.correct).toBe(false);
  });
});
