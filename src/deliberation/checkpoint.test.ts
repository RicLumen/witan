import { describe, expect, it } from 'vitest';
import {
  checkResumedConnectionBinding, projectFrozenParticipant, validateCheckpoint,
} from './checkpoint.js';
import { QuotaScheduler } from './scheduler.js';

/** Complete v1 engine state consistent with a phase (rounds length follows the boundary). */
const v1State = (phase: string, maxRounds: number): Record<string, unknown> => {
  const n = phase === 'preflight' ? 0 : phase.startsWith('round:') ? Number(phase.slice('round:'.length)) : maxRounds;
  return {
    rounds: Array.from({ length: n }, (_, i) => ({ round: i + 1, blind: i === 0, responses: [{ participant: 'a', ok: true, text: 'x' }] })),
    summaryMarkdown: '',
    summaryStatus: phase === 'summarize' || phase === 'verify' ? 'ok' : 'skipped',
    verification: phase === 'verify' ? { status: 'passed', verifier: 'a', issues: [], verifiedConclusion: '', rawText: '' } : null,
    stages: [],
    parseErrors: [],
    degraded: [],
    startedAt: 't0',
  };
};

const base = (): Record<string, unknown> => ({
  schema_version: 1,
  job_id: 'witan-1',
  protocol: 'v1',
  phase: 'round:1',
  state: v1State('round:1', 2),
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
    const withOwn = validateCheckpoint({
      ...base(),
      pending: { phase: 'round:2', views: { a: [{ name: '观点A', text: 'mine', own: true }, { name: '观点B', text: 'theirs', own: false }] } },
    });
    expect(withOwn.pending?.views?.a[0]).toMatchObject({ own: true, text: 'mine' });
    expect(() => validateCheckpoint({
      ...base(),
      pending: { phase: 'round:2', views: { a: [{ name: '观点A', text: 'mine', own: 'yes' }] } },
    })).toThrow(/own/);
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
      schema_version: 1, job_id: 'j', protocol: 'v1', phase: 'preflight', state: v1State('preflight', 1),
      calls_made: 0, topic: 't', max_rounds: 1,
      roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
      frozen_roster: {
        deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null,
        degraded: [], participants: [frozen],
      },
      updated_at: 't0',
    }).frozen_roster.participants[0].quota).toEqual({ rpm: 10, rpd: 5 });
  });

  it('projects subscription quota fields field-by-field (nested keys never leak)', () => {
    const full = {
      rpm: 10, billing_type: 'subscription', pool_state: 'declared', window: 'weekly',
      reset_at: '2026-11-02T00:00:00.000Z', remaining: 42, remaining_unit: 'requests',
      remaining_source: 'manual', remaining_observed_at: '2026-10-26T19:00:00.000Z',
      max_concurrency: 5, api_key: 'sk-secret',
    };
    const frozen = projectFrozenParticipant('a', {
      transport: 'mock', quota: full,
    } as never);
    const { api_key: _dropped, ...expected } = full;
    expect(frozen.quota).toEqual(expected);
    expect(validateCheckpoint({
      schema_version: 1, job_id: 'j', protocol: 'v1', phase: 'preflight', state: v1State('preflight', 1),
      calls_made: 0, topic: 't', max_rounds: 1,
      roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
      frozen_roster: {
        deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null,
        degraded: [], participants: [frozen],
      },
      updated_at: 't0',
    }).frozen_roster.participants[0].quota).toEqual(expected);
  });

  it('reads a frozen pool_state verified back as declared (UAA-L08)', () => {
    const frozen = projectFrozenParticipant('a', {
      transport: 'mock', quota: { billing_type: 'subscription', pool_state: 'declared', window: 'weekly' },
    } as never);
    frozen.quota!.pool_state = 'verified' as never;
    const loaded = validateCheckpoint({
      schema_version: 1, job_id: 'j', protocol: 'v1', phase: 'preflight', state: v1State('preflight', 1),
      calls_made: 0, topic: 't', max_rounds: 1,
      roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
      frozen_roster: {
        deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null,
        degraded: [], participants: [frozen],
      },
      updated_at: 't0',
    });
    expect(loaded.frozen_roster.participants[0].quota).toEqual({
      billing_type: 'subscription', pool_state: 'declared', window: 'weekly',
    });
    expect(JSON.stringify(loaded.frozen_roster)).not.toContain('verified');
  });

  it('reads a legacy restricted_read that still contains proxy_url (UAA-L18)', () => {
    const cp = base();
    (cp.frozen_roster as { participants: Record<string, unknown>[] }).participants[0].restricted_read = {
      proxy_url: 'http://127.0.0.1:9',
      proxy_env_var: 'ANTHROPIC_BASE_URL',
      home_dir: '/home/user',
      cover_dirs: ['/repo'],
      keep_dirs: ['/home/user/.npm-global'],
    };
    const loaded = validateCheckpoint(cp);
    expect(loaded.frozen_roster.participants[0].restricted_read).toEqual({
      proxy_url: 'http://127.0.0.1:9',
      proxy_env_var: 'ANTHROPIC_BASE_URL',
      home_dir: '/home/user',
      cover_dirs: ['/repo'],
      keep_dirs: ['/home/user/.npm-global'],
    });
  });

  it('freezes connection quota_pool and directory-only restricted_read (UAA-L18)', () => {
    const frozen = projectFrozenParticipant('c', {
      transport: 'claude-code',
      connection: 'proxy-c',
      quota: { rpm: 10 },
      restricted_read: { home_dir: '/home/user', cover_dirs: ['/repo'] },
    }, {
      'proxy-c': {
        endpoint: 'http://127.0.0.1:8080',
        wire_protocol: 'anthropic',
        route_profile: 'anthropic-messages-v1',
        quota_pool: { pool_state: 'unknown', billing_type: 'subscription' },
        capability: { generation: 'none', tools: 'none' },
        visibility: 'gateway',
      },
    });
    expect(frozen.quota).toEqual({ rpm: 10, pool_state: 'unknown', billing_type: 'subscription' });
    expect(frozen.restricted_read).toEqual({ home_dir: '/home/user', cover_dirs: ['/repo'] });
    expect(frozen.restricted_read).not.toHaveProperty('proxy_url');
  });

  it('rejects blank window/remaining_unit in a frozen quota (round-1 P2-1)', () => {
    const frozen = projectFrozenParticipant('a', {
      transport: 'mock', quota: { window: '', remaining_unit: '   ' },
    } as never);
    expect(() => validateCheckpoint({
      schema_version: 1, job_id: 'j', protocol: 'v1', phase: 'preflight', state: v1State('preflight', 1),
      calls_made: 0, topic: 't', max_rounds: 1,
      roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
      frozen_roster: {
        deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null,
        degraded: [], participants: [frozen],
      },
      updated_at: 't0',
    })).toThrow(/quota/);
  });

  it('strips URL-embedded auth even with surrounding whitespace', () => {
    const frozen = projectFrozenParticipant('a', {
      transport: 'openai-compatible', base_url: ' https://user:pass@host/v1 ',
    } as never);
    expect(frozen.base_url).toBe('https://host/v1');
    expect(frozen.base_url_auth_stripped).toBe(true);
  });

  it('freezes gateway connection identity and refuses binding switches on resume', () => {
    const connections = {
      gw: { endpoint: 'http://127.0.0.1:3425', wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
    } as never;
    const auth = {
      'gw-auth': { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: 'cred-1' } },
    } as never;
    const frozen = projectFrozenParticipant('g', {
      transport: 'gateway', connection: 'gw', model: 'm',
    } as never, connections, auth);
    expect(frozen.connection).toBe('gw');
    expect(frozen.connection_binding).toEqual({
      name: 'gw', endpoint: 'http://127.0.0.1:3425', wireProtocol: 'chat',
      routeProfile: 'openai-chat-v1', scheme: 'bearer', credentialId: 'cred-1',
    });
    expect('api_key' in frozen).toBe(false);
    expect(checkResumedConnectionBinding(frozen, connections, auth)).toEqual({ ok: true });
    // Endpoint switch refuses.
    const moved = {
      gw: { endpoint: 'http://127.0.0.1:9999', wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
    } as never;
    expect(checkResumedConnectionBinding(frozen, moved, auth).ok).toBe(false);
    // Credential switch refuses.
    const rekeyed = {
      'gw-auth': { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: 'cred-2' } },
    } as never;
    expect(checkResumedConnectionBinding(frozen, connections, rekeyed).ok).toBe(false);
    // Dropped connection refuses.
    expect(checkResumedConnectionBinding(frozen, {} as never, auth).ok).toBe(false);
    // A pre-binding checkpoint (connection but no binding) refuses fail-closed.
    expect(checkResumedConnectionBinding({ ...frozen, connection_binding: undefined }, connections, auth).ok).toBe(false);
    // Non-gateway participants carry neither field.
    const plain = projectFrozenParticipant('a', { transport: 'mock' } as never);
    expect(plain.connection).toBeUndefined();
    expect(plain.connection_binding).toBeUndefined();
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

describe('round-2 review fixes (PR #44)', () => {
  it('strips URL-embedded auth in lenient spellings new URL() accepts', () => {
    for (const raw of ['https:/user:pass@host/v1', 'https:\t//user:pass@host/v1', 'https://user@host/v1']) {
      const frozen = projectFrozenParticipant('a', { transport: 'openai-compatible', base_url: raw } as never);
      expect(frozen.base_url).toBe('https://host/v1');
      expect(frozen.base_url_auth_stripped).toBe(true);
    }
  });

  it('keeps credential-free base URLs untouched (no normalization side effects)', () => {
    const frozen = projectFrozenParticipant('a', { transport: 'openai-compatible', base_url: 'https://host/v1' } as never);
    expect(frozen.base_url).toBe('https://host/v1');
    expect(frozen.base_url_auth_stripped).toBeUndefined();
    const bare = projectFrozenParticipant('a', { transport: 'openai-compatible', base_url: '127.0.0.1:3425' } as never);
    expect(bare.base_url).toBe('127.0.0.1:3425');
  });

  it('rejects a nonsense phase, a null v1 state, and a rounds-length mismatch at validation', () => {
    expect(() => validateCheckpoint({ ...base(), phase: 'nonsense', state: v1State('round:1', 2) })).toThrow('boundary');
    expect(() => validateCheckpoint({ ...base(), phase: 'round:1', state: null })).toThrow('object');
    expect(() => validateCheckpoint({ ...base(), phase: 'round:2' })).toThrow('rounds length');
    expect(() => validateCheckpoint({ ...base(), phase: 'verify', state: v1State('round:2', 2) })).toThrow('verification');
  });

  it('rejects a frozen base_url that still carries embedded credentials', () => {
    const bad = base();
    (bad.frozen_roster as { participants: unknown[] }).participants =
      [{ id: 'a', transport: 'mock', base_url: 'https:/user:pass@host/v1' }];
    expect(() => validateCheckpoint(bad)).toThrow('embedded credentials');
  });

  it('rejects malformed v1 state internals instead of passing a shell to resume', () => {
    const withState = (state: unknown) => validateCheckpoint({ ...base(), state });
    const good = v1State('round:1', 2);
    expect(() => withState({ ...good, rounds: [null] })).toThrow('rounds[0]');
    expect(() => withState({ ...good, rounds: [{ round: 1, blind: true, responses: [{ participant: 'a' }] }] })).toThrow('responses[0]');
    expect(() => withState({ ...good, stages: [{ stage: 'bogus', status: 'ok' }] })).toThrow('stages[0]');
    expect(() => withState({ ...good, stages: [{ stage: 'rounds', status: 'weird' }] })).toThrow('stages[0]');
    expect(() => withState({ ...good, parseErrors: [42] })).toThrow('parseErrors');
    expect(() => withState({
      ...v1State('verify', 2),
      verification: { status: 'passed', verifier: 'a', issues: [1], verifiedConclusion: '', rawText: '' },
    })).toThrow('verification');
  });

  it('accepts settled pending results with empty output or error strings', () => {
    expect(validateCheckpoint({
      ...base(), pending: { phase: 'decide', result: { ok: true, output: '' } },
    }).pending?.result).toEqual({ ok: true, output: '' });
    expect(validateCheckpoint({
      ...base(), pending: { phase: 'decide', result: { ok: false, error: '' } },
    }).pending?.result).toEqual({ ok: false, error: '' });
    expect(() => validateCheckpoint({
      ...base(), pending: { phase: 'decide', result: { ok: true } },
    })).toThrow('output');
  });
});
