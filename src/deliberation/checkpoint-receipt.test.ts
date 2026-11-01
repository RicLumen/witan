import { describe, expect, it } from 'vitest';
import { validateCheckpoint } from './checkpoint.js';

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

const receipt = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  requestedModel: 'm-req',
  reportedModel: 'm-rep',
  usage: { input: 11, output: 22, basis: 'reported' },
  source: 'direct',
  ...extra,
});

describe('v1 pending 回执贯通（S1 round-1 P1-1）', () => {
  it('pending responses 与 result 的回执通过校验后保留', () => {
    const cp = validateCheckpoint({
      ...base(),
      pending: {
        phase: 'round:2',
        responses: { a: { ok: true, text: 'x', receipt: receipt() } },
        result: { ok: true, output: 'sum', receipt: receipt({ reportedModel: null, source: 'gateway' }) },
      },
    });
    expect((cp.pending?.responses as Record<string, { receipt?: unknown }>)['a'].receipt).toEqual(receipt());
    const result = cp.pending?.result as { receipt?: unknown };
    expect(result.receipt).toEqual(receipt({ reportedModel: null, source: 'gateway' }));
  });
  it('无回执旧 pending 仍通过（回执缺失≠损坏）', () => {
    const cp = validateCheckpoint({
      ...base(),
      pending: { phase: 'round:2', responses: { a: { ok: true, text: 'x' } }, result: { ok: true, output: 'sum' } },
    });
    expect((cp.pending?.responses as Record<string, { receipt?: unknown }>)['a'].receipt).toBeUndefined();
    expect((cp.pending?.result as { receipt?: unknown }).receipt).toBeUndefined();
  });
  it('畸形回执拒绝：缺 requestedModel、负用量、非法 basis、非法 source', () => {
    const bad = [
      { requestedModel: '', reportedModel: null, usage: { basis: 'reported' }, source: 'direct' },
      receipt({ usage: { input: -5, basis: 'reported' } }),
      receipt({ usage: { basis: 'guess' } }),
      receipt({ source: 'proxy' }),
      receipt({ reportedModel: '' }),
      receipt({ upstreamReported: 'no' }),
      receipt({ gatewayReported: 'codex' }),
      receipt({ gatewayReported: { provider: 'codex', accessToken: 'secret' } }),
      receipt({ gatewayReported: { provider: '' } }),
    ];
    for (const r of bad) {
      expect(() => validateCheckpoint({
        ...base(),
        pending: { phase: 'round:2', responses: { a: { ok: true, text: 'x', receipt: r } } },
      })).toThrow(/receipt/);
    }
  });
  it('state 层回执同样校验：summaryReceipt 与 response receipt 畸形拒绝、合法通过', () => {
    const okState = v1State('summarize', 2);
    (okState as Record<string, unknown>).summaryReceipt = receipt();
    (okState as { rounds: { responses: unknown[] }[] }).rounds[0].responses = [{ participant: 'a', ok: true, text: 'x', receipt: receipt() }];
    (okState as Record<string, unknown>).summaryReceipt = receipt({
      source: 'gateway',
      gatewayReported: { provider: 'codex', model: 'codex/gpt-6.1-sol' },
    });
    expect(() => validateCheckpoint({ ...base(), phase: 'summarize', state: okState })).not.toThrow();
    const badState = v1State('summarize', 2);
    (badState as Record<string, unknown>).summaryReceipt = {};
    expect(() => validateCheckpoint({ ...base(), phase: 'summarize', state: badState })).toThrow(/summaryReceipt/);
  });
});
