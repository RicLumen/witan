import { describe, expect, it } from 'vitest';
import {
  projectFrozenParticipant, validateCheckpoint, type Checkpoint,
} from './checkpoint.js';
import { QuotaScheduler } from './scheduler.js';

const base = (): Record<string, unknown> => ({
  schema_version: 1,
  job_id: 'witan-1',
  protocol: 'v1',
  phase: 'round:1',
  state: { rounds: [] },
  calls_made: 3,
  topic: 't',
  max_rounds: 2,
  roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
  frozen_roster: {
    deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null,
    degraded: [], participants: [{ id: 'a', transport: 'mock' }],
  },
  updated_at: 't0',
});

describe('validateCheckpoint', () => {
  it('accepts a minimal valid checkpoint', () => {
    const cp = validateCheckpoint(base());
    expect(cp.job_id).toBe('witan-1');
    expect(cp.pending).toBeUndefined();
  });

  it('accepts a graceful-pause pending (round responses + views + single-call result)', () => {
    const cp = validateCheckpoint({
      ...base(),
      phase: 'round:1',
      pending: {
        phase: 'round:2',
        responses: { a: { ok: true, text: 'x' }, b: { ok: false, error: 'boom' } },
        views: { a: [{ name: '观点 A', text: 'x' }] },
      },
    });
    expect(cp.pending?.responses?.b.ok).toBe(false);
    const single = validateCheckpoint({ ...base(), pending: { phase: 'decide', result: { ok: false, error: 'decider down' } } });
    expect(single.pending?.result).toEqual({ ok: false, error: 'decider down' });
  });

  it('rejects bad versions, empty topic, negative calls, and api_key leakage', () => {
    expect(() => validateCheckpoint({ ...base(), schema_version: 2 })).toThrow('schema_version');
    expect(() => validateCheckpoint({ ...base(), topic: '' })).toThrow('topic');
    expect(() => validateCheckpoint({ ...base(), calls_made: -1 })).toThrow('calls_made');
    expect(() => validateCheckpoint({ ...base(), max_rounds: 0 })).toThrow('max_rounds');
    const leaked = base();
    (leaked.frozen_roster as { participants: unknown[] }).participants = [{ id: 'a', transport: 'mock', api_key: 'sk-secret' }];
    expect(() => validateCheckpoint(leaked)).toThrow('api_key');
  });

  it('rejects malformed pending (cancelled-as-failed has no representation)', () => {
    expect(() => validateCheckpoint({ ...base(), pending: { phase: 'round:2', responses: { a: { ok: 'yes' } } } })).toThrow();
    expect(() => validateCheckpoint({ ...base(), pending: { phase: 'decide', result: { ok: true } } })).toThrow('output');
  });
});

describe('projectFrozenParticipant', () => {
  it('projects the allowlist and never copies api_key', () => {
    const frozen = projectFrozenParticipant('a', {
      transport: 'openai-compatible', model: 'm', base_url: 'https://x/v1', api_key: 'sk-secret',
      reasoning_effort: 'high', system_prompt: 'sp', quota: { rpm: 10 }, quota_group: 'g', free_tier: true,
    } as never);
    expect(frozen).toEqual({
      id: 'a', transport: 'openai-compatible', model: 'm', base_url: 'https://x/v1',
      reasoning_effort: 'high', system_prompt: 'sp', quota: { rpm: 10 }, quota_group: 'g', free_tier: true,
      had_credential: true,
    });
    expect('api_key' in frozen).toBe(false);
  });

  it('strips URL-embedded auth and flags it', () => {
    const frozen = projectFrozenParticipant('a', {
      transport: 'openai-compatible', base_url: 'https://user:pass@host/v1',
    } as never);
    expect(frozen.base_url).toBe('https://host/v1');
    expect(frozen.base_url_auth_stripped).toBe(true);
    expect(frozen.had_credential).toBe(false);
  });

  it('refuses a participant without transport', () => {
    expect(() => projectFrozenParticipant('a', { model: 'm' } as never)).toThrow('transport');
  });

  it('projects quota field-by-field (nested keys never leak)', () => {
    const frozen = projectFrozenParticipant('a', {
      transport: 'mock', quota: { rpm: 10, rpd: 5, api_key: 'sk-secret' },
    } as never);
    expect(frozen.quota).toEqual({ rpm: 10, rpd: 5 });
    expect(validateCheckpoint({
      schema_version: 1, job_id: 'j', protocol: 'v1', phase: 'preflight', state: {},
      calls_made: 0, topic: 't', max_rounds: 1,
      roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
      frozen_roster: {
        deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null,
        degraded: [], participants: [frozen],
      },
      updated_at: 't0',
    }).frozen_roster.participants[0].quota).toEqual({ rpm: 10, rpd: 5 });
  });

  it('strips URL-embedded auth even with surrounding whitespace', () => {
    const frozen = projectFrozenParticipant('a', {
      transport: 'openai-compatible', base_url: ' https://user:pass@host/v1 ',
    } as never);
    expect(frozen.base_url).toBe('https://host/v1');
    expect(frozen.base_url_auth_stripped).toBe(true);
  });
});

describe('QuotaScheduler initialCallsMade (resume seed)', () => {
  it('seeds totalCalls and keeps the budget boundary', () => {
    const s = new QuotaScheduler(200, undefined as never, { initialCallsMade: 199 });
    expect(s.callsMade).toBe(199);
    const full = new QuotaScheduler(200, undefined as never, { initialCallsMade: 200 });
    expect(full.callsMade).toBe(200);
  });

  it('rejects negative, fractional, and over-cap seeds', () => {
    expect(() => new QuotaScheduler(200, undefined as never, { initialCallsMade: -1 })).toThrow('initialCallsMade');
    expect(() => new QuotaScheduler(200, undefined as never, { initialCallsMade: 1.5 })).toThrow('initialCallsMade');
    expect(() => new QuotaScheduler(200, undefined as never, { initialCallsMade: 201 })).toThrow('initialCallsMade');
  });
});
