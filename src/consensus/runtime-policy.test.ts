import { afterEach, expect, it, vi } from 'vitest';
import { AuditLedger } from './audit.js';
import { CallBudget, TokenBudget, meteredCall, OUTPUT_CAPS, type MeteringCtx } from './metering.js';
import { QuotaScheduler } from '../deliberation/scheduler.js';
import { MockProvider } from '../providers/mock.js';

function context(): MeteringCtx {
  return {
    calls: new CallBudget({ ...OUTPUT_CAPS }), tokens: new TokenBudget(10000),
    usage: [], audit: new AuditLedger(), parseErrors: [],
    quotaOf: () => ({ rpm: 60 }),
  };
}
afterEach(() => vi.useRealTimers());

it('records and settles each retry separately, retaining request charges for failures', async () => {
  const ctx = context();
  ctx.quotaOf = () => ({ rpd: 3 });
  const scheduler = new QuotaScheduler(20, undefined, { backoffMs: [0] });
  const provider = new MockProvider('p', { replies: (i) => {
    if (i < 2) throw new Error('503 unavailable');
    return '12345678';
  } });
  expect(await meteredCall(ctx, 'confirm', 'p', provider, '1234', 'confirm', { scheduler })).toBe('12345678');
  expect(provider.calls).toHaveLength(3);
  expect(scheduler.callsMade).toBe(3);
  expect(ctx.usage.map(u => [u.ok, u.inputTokens, u.outputTokens, u.settled])).toEqual([
    [false, 1, 0, 1], [false, 1, 0, 1], [true, 1, 2, 3],
  ]);
  expect(ctx.tokens.consumed).toBe(5);
  expect(ctx.tokens.inFlight).toBe(0);
  expect(await meteredCall(ctx, 'confirm', 'p', provider, '1234', 'again', { scheduler })).toBeNull();
  expect(provider.calls).toHaveLength(3);
  expect(ctx.usage).toHaveLength(3);
});

it('rejects oversized output and accounts its full usage', async () => {
  const ctx = context();
  const provider = new MockProvider('p', ['x'.repeat((OUTPUT_CAPS.confirm + 10) * 4)]);
  const scheduler = new QuotaScheduler();
  expect(await meteredCall(ctx, 'confirm', 'p', provider, '1234', 'confirm', { scheduler })).toBeNull();
  expect(ctx.usage).toHaveLength(1);
  expect(ctx.usage[0]).toMatchObject({ ok: false, outputTokens: 810, settled: 811 });
  expect(ctx.tokens.consumed).toBe(811);
  expect(ctx.tokens.inFlight).toBe(0);
  expect(scheduler.callsMade).toBe(1);
  expect(ctx.parseErrors.join()).toContain('exceeded class cap');
});

it('cancels a paced confirmation before dispatch and never charges it', async () => {
  vi.useFakeTimers();
  const ctx = context();
  const scheduler = new QuotaScheduler();
  await scheduler.schedule('p', { rpm: 60 }, async () => 'prime pacing');
  const provider = new MockProvider('p');
  const pending = meteredCall(ctx, 'confirm', 'p', provider, 'q', 'confirm', { scheduler, timeoutMs: 100 });
  await vi.advanceTimersByTimeAsync(100);
  expect(await pending).toBeNull();
  await vi.advanceTimersByTimeAsync(2000);
  expect(provider.calls).toHaveLength(0);
  expect(scheduler.callsMade).toBe(1);
  expect(ctx.usage).toHaveLength(0);
  expect(ctx.tokens.consumed).toBe(0);
  expect(ctx.tokens.inFlight).toBe(0);
  expect(ctx.parseErrors.join()).toContain('timed out');
});

it('aborts in-flight confirmations and settles once even if the provider returns late', async () => {
  vi.useFakeTimers();
  const ctx = context();
  const provider = new MockProvider('p');
  let signal: AbortSignal | undefined;
  let finish!: (text: string) => void;
  vi.spyOn(provider, 'chat').mockImplementation((_m, _s, ...args: unknown[]) => {
    signal = (args[0] as { signal: AbortSignal }).signal;
    return new Promise(resolve => { finish = resolve; });
  });
  const pending = meteredCall(ctx, 'confirm', 'p', provider, 'q', 'confirm', { scheduler: new QuotaScheduler(), timeoutMs: 100 });
  await vi.advanceTimersByTimeAsync(100);
  expect(await pending).toBeNull();
  expect(signal?.aborted).toBe(true);
  expect(ctx.usage).toHaveLength(1);
  expect(ctx.tokens.consumed).toBe(801);
  finish('late');
  await vi.advanceTimersByTimeAsync(2000);
  expect(ctx.usage).toHaveLength(1);
  expect(ctx.tokens.consumed).toBe(801);
  expect(ctx.tokens.inFlight).toBe(0);
});
