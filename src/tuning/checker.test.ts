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

  it('correct reasoning that mentions neighbours still passes (round 1 P1 regression)', () => {
    // "31 + 32 + 33 = 96" is correct reasoning for "middle is 32";
    // a bare-token anti-fact on 31/33 would have vetoed it.
    const out = checkTask('中间数为 32，因为 31 + 32 + 33 = 96。', {
      id: 'arith-001',
      topic: 'x',
      mustContain: ['32'],
    });
    expect(out.correct).toBe(true);
    expect(out.missed).toEqual([]);
  });

  it('exact value passes even when an approximation is also stated', () => {
    const out = checkTask('光速是 299792458 米每秒，约 3 亿。', {
      id: 'fact-003',
      topic: 'x',
      mustContain: ['299792458'],
    });
    expect(out.correct).toBe(true);
  });

  it('blank keywords fail closed on direct calls, bypassing validateTasks (round 2 P2 regression)', () => {
    // Blank mustContain matches everything after normalization — must not pass.
    expect(checkTask('', { id: 'x', topic: 't', mustContain: ['   '] }).correct).toBe(false);
    expect(checkTask('anything', { id: 'x', topic: 't', mustContain: ['   '] }).correct).toBe(false);
    // Blank mustContain mixed with a hit key still fails the whole task.
    expect(checkTask('法国的首都是巴黎。', { id: 'x', topic: 't', mustContain: ['巴黎', ' '] }).correct).toBe(false);
    // Blank forbidden keyword fails closed too, even when all keys hit.
    expect(
      checkTask('法国的首都是巴黎。', { id: 'x', topic: 't', mustContain: ['巴黎'], mustNotContain: ['  '] }).correct,
    ).toBe(false);
  });
});
