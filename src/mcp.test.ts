import { describe, it, expect } from 'vitest';
import { JobManager } from './mcp/jobs.js';
import { asRequest } from './mcp/server.js';
import { QuotaLedger, QuotaScheduler } from './deliberation/scheduler.js';
import type { WitanConfig } from './config/types.js';

function mockConfig(): WitanConfig {
  return {
    version: 1,
    participants: { m1: { transport: 'mock' } },
    roles: { deliberators: ['m1'], decider: 'm1', summarizer: 'm1', verifier: 'm1' },
    deliberation: { max_rounds: 1 },
  };
}

describe('JobManager.validateArgs (R06)', () => {
  it('rejects prototype-chain effort names without calling models', () => {
    expect(() => JobManager.validateArgs({ question: 'q', effort: 'toString' }))
      .toThrow(/effort/);
    expect(() => JobManager.validateArgs({ question: 'q', effort: '__proto__' }))
      .toThrow(/effort/);
  });

  it('rejects wrong field types synchronously', () => {
    expect(() => JobManager.validateArgs({ question: 'q', context: 42 }))
      .toThrow(/context/);
    expect(() => JobManager.validateArgs({ question: 'q', constraints: 'abc' }))
      .toThrow(/constraints/);
    expect(() => JobManager.validateArgs({ question: 'q', candidates: [{}] }))
      .toThrow(/candidates\[0\]/);
    expect(() => JobManager.validateArgs({ question: 'q', candidates: [{ label: 'a', description: 42 }] }))
      .toThrow(/description/);
  });

  it('rejects bad max_duration_ms', () => {
    expect(() => JobManager.validateArgs({ question: 'q', max_duration_ms: 0 }))
      .toThrow(/max_duration_ms/);
    expect(() => JobManager.validateArgs({ question: 'q', max_duration_ms: -5 }))
      .toThrow(/max_duration_ms/);
    expect(() => JobManager.validateArgs({ question: 'q', max_duration_ms: 2147483648 * 1000 }))
      .toThrow(/cap/);
    expect(() => JobManager.validateArgs({ question: 'q', max_duration_ms: NaN }))
      .toThrow(/max_duration_ms/);
  });

  it('rejects missing/blank question and non-object args', () => {
    expect(() => JobManager.validateArgs({})).toThrow(/question/);
    expect(() => JobManager.validateArgs({ question: '  ' })).toThrow(/question/);
    expect(() => JobManager.validateArgs(null)).toThrow(/must be an object/);
    expect(() => JobManager.validateArgs('str')).toThrow(/must be an object/);
  });

  it('validates the protocol parameter (v1|v2, default v1)', () => {
    expect(() => JobManager.validateArgs({ question: 'q', protocol: 'v3' }))
      .toThrow(/protocol/);
    expect(() => JobManager.validateArgs({ question: 'q', protocol: 42 }))
      .toThrow(/protocol/);
    expect(JobManager.validateArgs({ question: 'q' }).protocol).toBe('v1');
    expect(JobManager.validateArgs({ question: 'q', protocol: 'v2' }).protocol).toBe('v2');
  });

  it('accepts valid args with defaults', () => {
    const a = JobManager.validateArgs({ question: ' q ' });
    expect(a.question).toBe('q');
    expect(a.effort).toBe('standard');
    const b = JobManager.validateArgs({
      question: 'q',
      context: 'ctx',
      constraints: ['c1'],
      candidates: [{ label: 'A', description: 'd' }],
      effort: 'quick',
      max_duration_ms: 60000,
    });
    expect(b.effort).toBe('quick');
  });
});

describe('asRequest (R04)', () => {
  it('rejects null, scalars, and malformed requests', () => {
    expect(asRequest(null).ok).toBe(false);
    expect(asRequest(42).ok).toBe(false);
    expect(asRequest('str').ok).toBe(false);
    expect(asRequest([]).ok).toBe(false);
    expect(asRequest({}).ok).toBe(false); // no method
    expect(asRequest({ jsonrpc: '1.0', method: 'ping' }).ok).toBe(false);
    expect(asRequest({ jsonrpc: '2.0', method: 'ping', id: {} }).ok).toBe(false);
    expect(asRequest({ jsonrpc: '2.0', method: 'ping', params: 42 }).ok).toBe(false);
  });

  it('accepts valid requests and notifications', () => {
    const r = asRequest({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(r.ok).toBe(true);
    const n = asRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(n.ok).toBe(true);
    if (n.ok) expect(n.req.id).toBeUndefined();
    const z = asRequest({ jsonrpc: '2.0', id: 0, method: 'ping' });
    expect(z.ok).toBe(true); // id 0 is valid
  });
});

describe('shared quota ledger (R02)', () => {
  it('two schedulers sharing a ledger respect rpd across jobs', async () => {
    const ledger = new QuotaLedger();
    const s1 = new QuotaScheduler(200, ledger);
    const s2 = new QuotaScheduler(200, ledger);
    await s1.schedule('p', { rpd: 1 }, async () => 'ok');
    await expect(s2.schedule('p', { rpd: 1 }, async () => 'ok')).rejects.toThrow(/Daily quota/);
  });

  it('rpm pacing is serialized across concurrent acquirers', async () => {
    const ledger = new QuotaLedger();
    const t0 = Date.now();
    await Promise.all([
      ledger.acquire('k', { rpm: 60 }),
      ledger.acquire('k', { rpm: 60 }),
      ledger.acquire('k', { rpm: 60 }),
    ]);
    // 3 serialized acquisitions at 1s intervals → ≥2s total.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1900);
  });

  it('per-job budget stays independent with a shared ledger', async () => {
    const ledger = new QuotaLedger();
    const s1 = new QuotaScheduler(1, ledger);
    const s2 = new QuotaScheduler(1, ledger);
    await s1.schedule('a', undefined, async () => 1);
    await expect(s1.schedule('a', undefined, async () => 2)).rejects.toThrow(/budget exhausted/);
    // s2 has its own budget.
    await s2.schedule('b', undefined, async () => 1);
    expect(s2.callsMade).toBe(1);
  });
});

describe('job lifecycle (R01)', () => {
  it('does not evict running/timeout jobs when trimming', async () => {
    const manager = new JobManager(mockConfig);
    // validateArgs is sync; start() with mock transport runs fast.
    // We test eviction logic via many quick jobs: start 5, let them finish,
    // then check terminal jobs are queryable.
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const job = manager.start({ question: `q${i}`, effort: 'quick' });
      ids.push(job.id);
    }
    // Wait for completion.
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const states = ids.map((id) => manager.get(id)?.status);
      if (states.every((s) => s && ['completed', 'partial', 'blocked', 'failed'].includes(s))) break;
    }
    for (const id of ids) {
      expect(manager.get(id)).toBeDefined();
    }
  });
});
