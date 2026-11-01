import { describe, expect, it } from 'vitest';
import { validateConfig } from './loader.js';
import type { WitanConfig } from './types.js';

const base = (participants: Record<string, unknown>): WitanConfig => ({
  version: 1, participants: participants as unknown as WitanConfig['participants'],
  roles: { deliberators: Object.keys(participants), decider: 'a', summarizer: 'a', verifier: 'a' },
  deliberation: { max_rounds: 1 },
});

const mock = (quota?: unknown) => ({ transport: 'mock', ...(quota !== undefined ? { quota } : {}) });

describe('S4 subscription quota config', () => {
  it('accepts a full subscription quota declaration', () => {
    expect(() => validateConfig(base({ a: mock({
      rpm: 10, billing_type: 'subscription', pool_state: 'declared', window: 'weekly',
      reset_at: '2026-11-02T00:00:00.000Z', remaining: 42, remaining_unit: 'requests',
      remaining_source: 'manual', remaining_observed_at: '2026-10-26T19:00:00.000Z',
      max_concurrency: 5,
    }) }))).not.toThrow();
  });

  it('accepts the old rpm/rpd-only shape (migration: new fields absent = unknown)', () => {
    expect(() => validateConfig(base({ a: mock({ rpm: 10, rpd: 5 }) }))).not.toThrow();
  });

  it.each([
    [{ billing_type: 'x' }, /quota\.billing_type/],
    [{ pool_state: 'x' }, /quota\.pool_state/],
    [{ window: '' }, /quota\.window/],
    [{ window: 5 }, /quota\.window/],
    [{ reset_at: 'not-a-date' }, /quota\.reset_at/],
    [{ remaining: -1 }, /quota\.remaining/],
    [{ remaining: Number.NaN }, /quota\.remaining/],
    [{ remaining_source: 'x' }, /quota\.remaining_source/],
    [{ remaining_observed_at: 'junk' }, /quota\.remaining_observed_at/],
    [{ max_concurrency: 0 }, /quota\.max_concurrency/],
    [{ max_concurrency: 1.5 }, /quota\.max_concurrency/],
  ])('rejects invalid quota %j', (quota, pattern) => {
    expect(() => validateConfig(base({ a: mock(quota) }) as unknown as WitanConfig)).toThrow(pattern);
  });

  it('rejects pool_state verified until evidence binding lands (UAA-L08)', () => {
    expect(() => validateConfig(base({ a: mock({ pool_state: 'verified' }) }))).toThrow(/UAA-L08/);
    expect(() => validateConfig(base({ a: mock({ pool_state: 'verified' }) }))).toThrow(/evidence binding/);
    expect(() => validateConfig(base({ a: mock({ pool_state: 'declared' }) }))).not.toThrow();
    expect(() => validateConfig(base({ a: mock({ pool_state: 'unknown' }) }))).not.toThrow();
  });

  it('accepts same-group participants that agree on pool fields', () => {
    const quota = { billing_type: 'subscription', pool_state: 'declared', window: 'weekly', reset_at: '2026-11-02T00:00:00.000Z', max_concurrency: 5 };
    expect(() => validateConfig(base({
      a: { transport: 'mock', quota_group: 'g', quota: { ...quota, remaining: 10 } },
      b: { transport: 'mock', quota_group: 'g', quota: { ...quota, remaining: 9 } },
    }))).not.toThrow();
  });

  it.each(['billing_type', 'pool_state', 'window', 'reset_at', 'max_concurrency'])(
    'rejects same-group participants that disagree on quota.%s', (field) => {
      const quota = { billing_type: 'subscription', pool_state: 'declared', window: 'weekly', reset_at: '2026-11-02T00:00:00.000Z', max_concurrency: 5 };
      expect(() => validateConfig(base({
        a: { transport: 'mock', quota_group: 'g', quota },
        b: { transport: 'mock', quota_group: 'g', quota: { ...quota, [field]: field === 'max_concurrency' ? 6 : 'other' } },
      }))).toThrow(new RegExp(`quota\\.${field}`));
    },
  );

  it('does not conflict when one same-group participant declares pool fields and another declares none', () => {
    const quota = { billing_type: 'subscription', window: 'weekly' };
    expect(() => validateConfig(base({
      a: { transport: 'mock', quota_group: 'g', quota },
      b: { transport: 'mock', quota_group: 'g', quota: {} },
    }))).not.toThrow();
    expect(() => validateConfig(base({
      a: { transport: 'mock', quota_group: 'g', quota },
      b: { transport: 'mock', quota_group: 'g' },
    }))).not.toThrow();
  });

  it('catches conflicts between later declarers even when the first participant declares nothing (round-2 P1)', () => {
    expect(() => validateConfig(base({
      a: { transport: 'mock', quota_group: 'g', quota: {} },
      b: { transport: 'mock', quota_group: 'g', quota: { window: 'weekly' } },
      c: { transport: 'mock', quota_group: 'g', quota: { window: 'daily' } },
    }))).toThrow(/quota\.window/);
    expect(() => validateConfig(base({
      a: { transport: 'mock', quota_group: 'g', quota: { billing_type: 'api' } },
      b: { transport: 'mock', quota_group: 'g', quota: { pool_state: 'declared' } },
      c: { transport: 'mock', quota_group: 'g', quota: { pool_state: 'unknown' } },
    }))).toThrow(/quota\.pool_state/);
    expect(() => validateConfig(base({
      a: { transport: 'mock', quota_group: 'g', quota: { billing_type: 'api' } },
      b: { transport: 'mock', quota_group: 'g', quota: { window: 'weekly' } },
      c: { transport: 'mock', quota_group: 'g', quota: { window: 'daily' } },
    }))).toThrow(/quota\.window/);
  });

  it('passes when later declarers agree with the first declared value', () => {
    expect(() => validateConfig(base({
      a: { transport: 'mock', quota_group: 'g', quota: {} },
      b: { transport: 'mock', quota_group: 'g', quota: { window: 'weekly' } },
      c: { transport: 'mock', quota_group: 'g', quota: { window: 'weekly' } },
    }))).not.toThrow();
  });

  it('does not compare pool fields across different groups', () => {
    expect(() => validateConfig(base({
      a: { transport: 'mock', quota_group: 'g1', quota: { billing_type: 'api' } },
      b: { transport: 'mock', quota_group: 'g2', quota: { billing_type: 'subscription' } },
    }))).not.toThrow();
  });
});
