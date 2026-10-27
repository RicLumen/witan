import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialStore } from './credential-store.js';
import { logoutCredential } from './commands.js';
import { TokenManager, type TokenRefresher } from './token-manager.js';
import type { CredentialRecord } from './types.js';

const tmpRoot = () => mkdtempSync(join(tmpdir(), 'witan-auth-restart-'));

const expiredOauth = (): CredentialRecord => ({
  schemaVersion: 1,
  revision: 1,
  credentialVersion: 'v1',
  providerProfile: 'codex',
  state: 'ready',
  value: { kind: 'oauth', accessToken: 'old-at', refreshToken: 'old-rt', expiresAt: '2026-01-01T00:00:00.000Z' },
});

describe('restart recovery (real store, stub refresher)', () => {
  it('a new manager instance reuses persisted tokens without refreshing', async () => {
    const dir = tmpRoot();
    try {
      const store1 = new CredentialStore(dir);
      const { ref } = store1.create('codex', expiredOauth().value as Extract<CredentialRecord['value'], { kind: 'oauth' }>);
      let calls = 0;
      const refresher: TokenRefresher = {
        async refresh() {
          calls++;
          return { accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' };
        },
      };
      const mgr1 = new TokenManager(store1, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
      const lease1 = await mgr1.getLease(ref, 'bearer');
      const h1: Record<string, string> = {};
      lease1.apply(h1);
      expect(h1.authorization).toBe('Bearer new-at');
      // Simulate a process restart: fresh store + manager over the same dir.
      const store2 = new CredentialStore(dir);
      const mgr2 = new TokenManager(store2, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
      const lease2 = await mgr2.getLease(ref, 'bearer');
      const h2: Record<string, string> = {};
      lease2.apply(h2);
      expect(h2.authorization).toBe('Bearer new-at');
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a crashed refresh intent blocks reuse after restart', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', expiredOauth().value as Extract<CredentialRecord['value'], { kind: 'oauth' }>);
      // Crash simulation: intent committed, result never written, lock released.
      await expect(store.withExclusive(ref, async (tx) => {
        tx.record.state = 'refreshing';
        tx.record.refreshAttempt = { id: 'att-1', startedAt: '2026-10-26T20:00:00.000Z' };
        await tx.commit();
        throw new Error('simulated crash');
      })).rejects.toThrow('simulated crash');
      expect(store.load(ref)?.state).toBe('refreshing');
      const mgr = new TokenManager(store, { now: () => Date.parse('2026-10-26T20:00:00.000Z') });
      await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_RELOGIN_REQUIRED' });
      const stored = store.load(ref);
      expect(stored?.state).toBe('reauth-required');
      expect(stored?.reauthReason).toBe('refresh_outcome_unknown');
      expect(stored?.value).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an externally held lock fails fast, and logout afterwards leaves no usable credential', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir, { lockTimeoutMs: 50 });
      const { ref } = store.create('codex', expiredOauth().value as Extract<CredentialRecord['value'], { kind: 'oauth' }>);
      // Holder timeout must cover Node helper startup (see the
      // AUTH_BUSY test); the contender keeps the short timeout.
      const store2 = new CredentialStore(dir, { lockTimeoutMs: 5000 });
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let acquired = false;
      const holder = store2.withExclusive(ref, async () => { acquired = true; await held; });
      for (let i = 0; i < 100 && !acquired; i++) await new Promise((r) => setTimeout(r, 10));
      expect(acquired).toBe(true);
      const mgr = new TokenManager(store, {
        refreshers: new Map([['codex', { async refresh() { return { accessToken: 'new-at', expiresAt: '2027-01-01T00:00:00.000Z' }; } }]]),
        now: () => Date.parse('2026-10-26T20:00:00.000Z'),
      });
      await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_BUSY' });
      release();
      await holder;
      // Logout is a real acquisition, so it needs the same generous
      // timeout as the holder: a 50ms budget cannot cover Node
      // helper startup, and the contender check above is what the
      // short timeout is actually for.
      const logoutStore = new CredentialStore(dir, { lockTimeoutMs: 5000 });
      const meta = await logoutCredential(logoutStore, ref.id);
      expect(meta.state).toBe('signed-out');
      // Same reason: reading the signed-out state needs a real
      // acquisition, which the 50ms budget cannot cover.
      const mgr2 = new TokenManager(logoutStore, {
        refreshers: new Map([['codex', { async refresh() { return { accessToken: 'new-at', expiresAt: '2027-01-01T00:00:00.000Z' }; } }]]),
        now: () => Date.parse('2026-10-26T20:00:00.000Z'),
      });
      await expect(mgr2.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_RELOGIN_REQUIRED' });
      expect(store.load(ref)?.value).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
