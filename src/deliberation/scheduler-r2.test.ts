import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuotaLedger, QuotaScheduler } from './scheduler.js';
import { OpenAICompatibleProvider } from '../providers/api/openai-compatible.js';
import { withRetry } from '../utils/retry.js';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const provider = () => new OpenAICompatibleProvider({ name: 'a', apiKey: 'controlled', model: 'm', baseURL: 'https://controlled.invalid/v1' });
const rateLimit = () => Object.assign(new Error('429 rate limit'), { status: 429, headers: new Headers({ 'retry-after-ms': '2000' }) });
const response = (status: number) => new Response(JSON.stringify(status === 200 ?
  { choices: [{ message: { content: 'ok' } }] } : { error: { message: 'rate limit', type: 'rate_limit' } }),
{ status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });

describe('R06 actual request quotas', () => {
  it('disables SDK retries: one chat call sends exactly one HTTP attempt', async () => {
    const fetcher = vi.fn(async () => response(429));
    vi.stubGlobal('fetch', fetcher);
    await expect(provider().chat([{ role: 'user', content: 'q' }])).rejects.toMatchObject({ status: 429 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('charges and paces every Witan retry using the real SDK', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-19T12:00:00Z'));
    const times: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => { times.push(Date.now()); return response(times.length < 3 ? 429 : 200); }));
    const scheduler = new QuotaScheduler(3, undefined, { backoffMs: [0] });
    const p = provider();
    const pending = scheduler.schedule('a', { rpm: 60, rpd: 3 }, () => p.chat([{ role: 'user', content: 'q' }]));
    await vi.runAllTimersAsync();
    expect(await pending).toBe('ok');
    expect(times).toHaveLength(3);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(1000);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(1000);
    expect(scheduler.callsMade).toBe(3);
  });

  it('rpd=1 stops the second actual attempt, without SDK bypass', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => response(429)); vi.stubGlobal('fetch', fetcher);
    const scheduler = new QuotaScheduler(20, undefined, { backoffMs: [0] });
    const p = provider();
    const checked = expect(scheduler.schedule('a', { rpd: 1 }, () => p.chat([{ role: 'user', content: 'q' }]))).rejects.toThrow(/Daily quota/);
    await vi.runAllTimersAsync(); await checked;
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(scheduler.callsMade).toBe(1);
  });

  it('atomically reserves a total budget of one across three different keys', async () => {
    const scheduler = new QuotaScheduler(1);
    const invoke = vi.fn(async () => 'ok');
    const results = await Promise.allSettled(['a', 'b', 'c'].map((id) => scheduler.schedule(id, undefined, invoke)));
    expect(results.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(scheduler.callsMade).toBe(1);
  });

  it('does not retry a provider-declared exhausted daily/billing quota', async () => {
    const scheduler = new QuotaScheduler();
    const invoke = vi.fn(async () => { throw Object.assign(new Error('429 quota exhausted'), { status: 429, code: 'insufficient_quota' }); });
    await expect(scheduler.schedule('a', undefined, invoke)).rejects.toThrow(/exhausted/);
    expect(invoke).toHaveBeenCalledTimes(1); expect(scheduler.callsMade).toBe(1);
  });

  it('shares a daily account ledger across aliases and concurrent jobs', async () => {
    const ledger = new QuotaLedger();
    const a = new QuotaScheduler(20, ledger), b = new QuotaScheduler(20, ledger);
    const invoke = vi.fn(async () => 'ok');
    const results = await Promise.allSettled([
      a.schedule('alias-1', { group: 'account', rpd: 1 }, invoke),
      b.schedule('alias-2', { group: 'account', rpd: 1 }, invoke),
    ]);
    expect(results.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(a.callsMade + b.callsMade).toBe(1);
    await expect(b.schedule('alias-3', { group: 'account' }, invoke)).rejects.toThrow(/Daily quota/);
  });

  it('honors server cooldown across jobs even when the failed call will not retry', async () => {
    vi.useFakeTimers();
    const ledger = new QuotaLedger();
    const a = new QuotaScheduler(20, ledger, { maxAttempts: 1 });
    const b = new QuotaScheduler(20, ledger);
    await expect(a.schedule('a', { group: 'account' }, async () => { throw rateLimit(); })).rejects.toThrow(/429/);
    const invoke = vi.fn(async () => 'ok');
    const pending = b.schedule('b', { group: 'account' }, invoke);
    await vi.advanceTimersByTimeAsync(1999); expect(invoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(await pending).toBe('ok');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('cancels quota waiting and refunds the unspent total reservation', async () => {
    vi.useFakeTimers();
    const scheduler = new QuotaScheduler(2);
    await scheduler.schedule('a', { rpm: 1 }, async () => 'first');
    const controller = new AbortController();
    const invoke = vi.fn(async () => 'never');
    const checked = expect(scheduler.schedule('a', { rpm: 1 }, invoke, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(10); controller.abort(); await checked;
    expect(invoke).not.toHaveBeenCalled(); expect(scheduler.callsMade).toBe(1);
    expect(await scheduler.schedule('b', undefined, async () => 'second')).toBe('second');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a waiter queued behind another quota waiter', async () => {
    vi.useFakeTimers();
    const scheduler = new QuotaScheduler();
    await scheduler.schedule('a', { rpm: 1 }, async () => 'first');
    const first = new AbortController(), second = new AbortController();
    const waiting = expect(scheduler.schedule('a', { rpm: 1 }, async () => 'never', first.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const queued = expect(scheduler.schedule('a', { rpm: 1 }, async () => 'never', second.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(10); second.abort(); await queued; first.abort(); await waiting;
    expect(scheduler.callsMade).toBe(1); expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels retry backoff without making another attempt', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const invoke = vi.fn(async () => { throw rateLimit(); });
    const checked = expect(withRetry(invoke, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1); controller.abort(); await checked;
    expect(invoke).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
});
