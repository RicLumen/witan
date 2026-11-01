import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QuotaLedger } from './scheduler.js';
import { FileQuotaStore, SCHEMA_VERSION, type QuotaSnapshot } from '../persistence/stores.js';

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
  it('tracks the latest pool description; a quota-less alias never clobbers', async () => {
    const { persistence } = memoryStore();
    const ledger = new QuotaLedger({ persistence });
    await ledger.acquire('group:g', { billing_type: 'subscription', pool_state: 'declared', window: 'weekly', reset_at: '2026-11-01T00:00:00.000Z', group: 'g' });
    expect(ledger.poolObservation('group:g')).toMatchObject({ pool_state: 'declared', reset_at: '2026-11-01T00:00:00.000Z' });
    // A quota-less alias must not erase the declaration.
    await ledger.acquire('group:g', { group: 'g' });
    expect(ledger.poolObservation('group:g')).toMatchObject({ pool_state: 'declared', window: 'weekly' });
    // Cross-restart: a new config's declaration supersedes the stale fact;
    // fields absent from the new declaration are retained, not cleared.
    const restarted = new QuotaLedger({ persistence });
    await restarted.acquire('group:g', { billing_type: 'subscription', pool_state: 'declared', reset_at: '2026-11-08T00:00:00.000Z', group: 'g' });
    expect(restarted.poolObservation('group:g')).toMatchObject({ pool_state: 'declared', reset_at: '2026-11-08T00:00:00.000Z', window: 'weekly' });
  });

  it('rejects invalid observations before mutating the pool', async () => {
    const { persistence, saved } = memoryStore();
    const ledger = new QuotaLedger({ persistence });
    await ledger.acquire('group:g', { remaining: 8, remaining_source: 'gateway', remaining_observed_at: '2026-10-26T19:00:00.000Z' });
    await expect(ledger.acquire('group:g', { remaining: 3, remaining_observed_at: 'not-a-date' })).rejects.toThrow(/remaining_observed_at/);
    await expect(ledger.acquire('group:g', { remaining: 3, remaining_source: 'bogus' } as never)).rejects.toThrow(/remaining_source/);
    await expect(ledger.acquire('group:g', { remaining: -1 })).rejects.toThrow(/remaining/);
    // Round-2 P2: every accepted pool field is validated, not just the
    // observation triple — a blank unit used to save poison that the next
    // load rejected as corrupt.
    await expect(ledger.acquire('group:g', { remaining: 3, remaining_unit: '   ' })).rejects.toThrow(/remaining_unit/);
    await expect(ledger.acquire('group:g', { window: '   ' })).rejects.toThrow(/window/);
    await expect(ledger.acquire('group:g', { billing_type: 'bogus' } as never)).rejects.toThrow(/billing_type/);
    await expect(ledger.acquire('group:g', { pool_state: 'bogus' } as never)).rejects.toThrow(/pool_state/);
    await expect(ledger.acquire('group:g', { pool_state: 'verified' } as never)).rejects.toThrow(/UAA-L08/);
    await expect(ledger.acquire('group:g', { reset_at: 'junk' })).rejects.toThrow(/reset_at/);
    await expect(ledger.acquire('group:g', { max_concurrency: 0 })).rejects.toThrow(/max_concurrency/);
    expect(ledger.poolObservation('group:g')).toMatchObject({ remaining: 8, remaining_source: 'gateway' });
    expect(ledger.poolObservation('group:g')?.window).toBeUndefined();
    expect(saved()?.pools['group:g']).toMatchObject({ remaining: 8 });
  });

  it('lets a newer manual observation overwrite an older upstream one (newest-wins by time, regardless of source)', async () => {
    const { persistence } = memoryStore();
    const ledger = new QuotaLedger({ persistence });
    await ledger.acquire('group:g', { remaining: 8, remaining_source: 'upstream', remaining_observed_at: '2026-10-26T19:00:00.000Z' });
    await ledger.acquire('group:g', { remaining: 5, remaining_source: 'manual', remaining_observed_at: '2026-10-26T20:00:00.000Z' });
    expect(ledger.poolObservation('group:g')).toMatchObject({ remaining: 5, remaining_source: 'manual' });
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

  it('does not gate calls on remaining or max_concurrency', async () => {
    const ledger = new QuotaLedger();
    await ledger.acquire('group:g', { remaining: 0, remaining_source: 'manual', max_concurrency: 1 });
    await ledger.acquire('group:g', { remaining: 0, remaining_source: 'manual', max_concurrency: 1 });
    expect(ledger.poolObservation('group:g')).toMatchObject({ remaining: 0, max_concurrency: 1 });
  });

  it('persists pool observations and restores them', async () => {
    const { persistence, saved } = memoryStore();
    const ledger = new QuotaLedger({ persistence });
    await ledger.acquire('group:g', {
      billing_type: 'subscription', pool_state: 'declared', window: 'weekly',
      remaining: 8, remaining_unit: 'requests', remaining_source: 'gateway',
      remaining_observed_at: '2026-10-26T19:00:00.000Z', max_concurrency: 5,
    });
    expect(saved()?.pools['group:g']).toMatchObject({ remaining: 8, window: 'weekly' });
    const restored = new QuotaLedger({ persistence });
    expect(restored.poolObservation('group:g')).toMatchObject({
      billing_type: 'subscription', pool_state: 'declared', window: 'weekly',
      remaining: 8, remaining_unit: 'requests', remaining_source: 'gateway', max_concurrency: 5,
    });
  });

  it('reads a legacy verified pool_state back as declared (UAA-L08)', async () => {
    const { persistence, saved } = memoryStore();
    persistence.save({
      schema_version: SCHEMA_VERSION,
      day_counts: {},
      limits: {},
      pools: { 'group:g': { billing_type: 'subscription', pool_state: 'verified' as never, window: 'weekly' } },
      last_call_at: {},
      cooldown_until: {},
    });
    const ledger = new QuotaLedger({ persistence });
    expect(ledger.poolObservation('group:g')?.pool_state).toBe('declared');
    expect(JSON.stringify(ledger.poolObservation('group:g'))).not.toContain('verified');
    await ledger.acquire('group:g', { reset_at: '2026-11-08T00:00:00.000Z' });
    expect(saved()?.pools['group:g']?.pool_state).toBe('declared');
    expect(JSON.stringify(saved()?.pools)).not.toContain('verified');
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
      // Blank labels are rejected too (round-1 P2-1: same rule as the loader).
      writeFileSync(path, JSON.stringify({
        schema_version: 1, day_counts: {}, limits: {},
        pools: { 'group:g': { window: '' } },
        last_call_at: {}, cooldown_until: {},
      }));
      expect(() => store.load()).toThrow(/corrupt state file/);
      writeFileSync(path, JSON.stringify({
        schema_version: 1, day_counts: {}, limits: {},
        pools: { 'group:g': { remaining_unit: '   ' } },
        last_call_at: {}, cooldown_until: {},
      }));
      expect(() => store.load()).toThrow(/corrupt state file/);
      // Historical `verified` is readable and comes back as `declared`.
      writeFileSync(path, JSON.stringify({
        schema_version: 1, day_counts: {}, limits: {},
        pools: { 'group:g': { billing_type: 'subscription', pool_state: 'verified', window: 'weekly', remaining: 8 } },
        last_call_at: {}, cooldown_until: {},
      }));
      const legacy = store.load()?.pools['group:g'];
      expect(legacy).toMatchObject({ billing_type: 'subscription', pool_state: 'declared', window: 'weekly', remaining: 8 });
      expect(JSON.stringify(legacy)).not.toContain('verified');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
