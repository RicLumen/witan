import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QuotaLedger } from './scheduler.js';
import { FileQuotaStore, type QuotaSnapshot } from '../persistence/stores.js';

const memoryStore = () => {
  let saved: QuotaSnapshot | undefined;
  return {
    persistence: {
      load: (): QuotaSnapshot | undefined => saved,
      save: (s: QuotaSnapshot): void => { saved = s; },
    },
    saved: () => saved,
  };
};

describe('S4 ledger pool observations', () => {
  it('merges pool descriptive fields first-wins', async () => {
    const { persistence } = memoryStore();
    const ledger = new QuotaLedger({ persistence });
    await ledger.acquire('group:g', { billing_type: 'subscription', window: 'weekly', group: 'g' });
    expect(ledger.poolObservation('group:g')).toMatchObject({ billing_type: 'subscription', window: 'weekly' });
    // A conflicting alias must not rewrite a known pool fact.
    await ledger.acquire('group:g', { billing_type: 'api', window: '5h', group: 'g' });
    expect(ledger.poolObservation('group:g')).toMatchObject({ billing_type: 'subscription', window: 'weekly' });
  });

  it('keeps the newest remaining observation; untimestamped never overwrites', async () => {
    const { persistence } = memoryStore();
    const ledger = new QuotaLedger({ persistence });
    await ledger.acquire('group:g', { remaining: 10, remaining_source: 'manual' });
    expect(ledger.poolObservation('group:g')?.remaining).toBe(10);
    await ledger.acquire('group:g', { remaining: 8, remaining_source: 'gateway', remaining_observed_at: '2026-10-26T19:00:00.000Z' });
    expect(ledger.poolObservation('group:g')).toMatchObject({ remaining: 8, remaining_source: 'gateway' });
    // Older timestamped observation does not win.
    await ledger.acquire('group:g', { remaining: 5, remaining_source: 'gateway', remaining_observed_at: '2026-10-26T18:00:00.000Z' });
    expect(ledger.poolObservation('group:g')?.remaining).toBe(8);
    // Untimestamped seed never overwrites a real observation.
    await ledger.acquire('group:g', { remaining: 3, remaining_source: 'manual' });
    expect(ledger.poolObservation('group:g')?.remaining).toBe(8);
  });

  it('persists pool observations and restores them', async () => {
    const { persistence, saved } = memoryStore();
    const ledger = new QuotaLedger({ persistence });
    await ledger.acquire('group:g', {
      billing_type: 'subscription', pool_state: 'verified', window: 'weekly',
      remaining: 8, remaining_unit: 'requests', remaining_source: 'gateway',
      remaining_observed_at: '2026-10-26T19:00:00.000Z', max_concurrency: 5,
    });
    expect(saved()?.pools['group:g']).toMatchObject({ remaining: 8, window: 'weekly' });
    const restored = new QuotaLedger({ persistence });
    expect(restored.poolObservation('group:g')).toMatchObject({
      billing_type: 'subscription', pool_state: 'verified', window: 'weekly',
      remaining: 8, remaining_unit: 'requests', remaining_source: 'gateway', max_concurrency: 5,
    });
  });

  it('old quota.json files without pools load with empty pools; corrupt pools are rejected', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-pool-'));
    try {
      const path = join(dir, 'quota.json');
      const store = new FileQuotaStore(path);
      writeFileSync(path, JSON.stringify({
        schema_version: 1, day_counts: {}, limits: {}, last_call_at: {}, cooldown_until: {},
      }));
      expect(store.load()?.pools).toEqual({});
      writeFileSync(path, JSON.stringify({
        schema_version: 1, day_counts: {}, limits: {},
        pools: { 'group:g': { billing_type: 'subscription', remaining: 8 } },
        last_call_at: {}, cooldown_until: {},
      }));
      expect(store.load()?.pools).toEqual({ 'group:g': { billing_type: 'subscription', remaining: 8 } });
      writeFileSync(path, JSON.stringify({
        schema_version: 1, day_counts: {}, limits: {},
        pools: { 'group:g': { billing_type: 'bogus' } },
        last_call_at: {}, cooldown_until: {},
      }));
      expect(() => store.load()).toThrow(/corrupt state file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
