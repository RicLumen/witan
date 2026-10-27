import { describe, expect, it } from 'vitest';
import { AuthError } from './errors.js';
import { TokenManager, type RefreshResult, type TokenRefresher } from './token-manager.js';
import type { CredentialRecord, CredentialRef, CredentialStorePort, CredentialTransaction } from './types.js';

/** In-memory port double mirroring the real store's commit contract. */
class FakeStore implements CredentialStorePort {
  private records = new Map<string, CredentialRecord>();
  private tails = new Map<string, Promise<void>>();
  /** Fail the nth commit attempt (1-based); null disables. */
  failOnCommitCount: number | null = null;
  /** Persist then throw on the nth commit (rename landed, dir fsync failed). */
  writeBeforeThrowOnCommitCount: number | null = null;
  /** Fail durability sync when true. */
  failSync = false;
  /** Block inside withExclusive forever when true (shutdown tests). */
  blockWithExclusive = false;
  commitCount = 0;

  syncCredentialsDir(): void {
    if (this.failSync) throw new Error('injected dir sync failure');
  }

  seed(record: CredentialRecord): CredentialRef {
    this.records.set(record.credentialVersion, JSON.parse(JSON.stringify(record)) as CredentialRecord);
    return { store: 'witan', id: record.credentialVersion };
  }

  load(ref: CredentialRef): CredentialRecord | undefined {
    const r = this.records.get(ref.id);
    return r ? (JSON.parse(JSON.stringify(r)) as CredentialRecord) : undefined;
  }

  async withExclusive<T>(ref: CredentialRef, op: (tx: CredentialTransaction) => Promise<T>): Promise<T> {
    const prev = this.tails.get(ref.id) ?? Promise.resolve();
    let release!: () => void;
    const cur = new Promise<void>((r) => { release = r; });
    const chained = prev.then(() => cur);
    this.tails.set(ref.id, chained);
    await prev.catch(() => {});
    if (this.blockWithExclusive) await new Promise<void>(() => {});
    try {
      const current = this.records.get(ref.id);
      if (!current) throw new AuthError('CREDENTIAL_NOT_FOUND', 'credential not found');
      let lastCommitted = JSON.stringify(current);
      let committedRevision = current.revision;
      const commitNow = async (): Promise<void> => {
        const now = JSON.stringify(tx.record);
        if (now === lastCommitted) return;
        this.commitCount++;
        if (this.writeBeforeThrowOnCommitCount === this.commitCount) {
          tx.record.revision = committedRevision + 1;
          this.records.set(ref.id, JSON.parse(JSON.stringify(tx.record)) as CredentialRecord);
          throw new Error('injected commit failure after write');
        }
        if (this.failOnCommitCount === this.commitCount) throw new Error('injected commit failure');
        tx.record.revision = committedRevision + 1;
        this.records.set(ref.id, JSON.parse(JSON.stringify(tx.record)) as CredentialRecord);
        committedRevision = tx.record.revision;
        lastCommitted = JSON.stringify(tx.record);
      };
      const tx: CredentialTransaction = {
        record: JSON.parse(lastCommitted) as CredentialRecord,
        commit: commitNow,
      };
      const result = await op(tx);
      await commitNow();
      return result;
    } finally {
      release();
      if (this.tails.get(ref.id) === chained) this.tails.delete(ref.id);
    }
  }
}

const oauthRecord = (over: Partial<CredentialRecord> & { value?: CredentialRecord['value'] } = {}): CredentialRecord => ({
  schemaVersion: 1,
  revision: 1,
  credentialVersion: 'v1',
  providerProfile: 'codex',
  state: 'ready',
  value: {
    kind: 'oauth', accessToken: 'old-at', refreshToken: 'old-rt',
    expiresAt: '2026-01-01T00:00:00.000Z',
  },
  ...over,
});

const stubRefresher = (result: RefreshResult, opts: { fail?: AuthError } = {}): TokenRefresher & { calls: number } => {
  const stub = {
    calls: 0,
    async refresh(): Promise<RefreshResult> {
      stub.calls++;
      if (opts.fail) throw opts.fail;
      return result;
    },
  };
  return stub;
};

describe('S3 token manager', () => {
  it('returns a bearer lease without refreshing an unexpired token', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord({ value: { kind: 'oauth', accessToken: 'at', refreshToken: 'rt', expiresAt: '2027-01-01T00:00:00.000Z' } }));
    const refresher = stubRefresher({ accessToken: 'new' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const lease = await mgr.getLease(ref, 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer at');
    expect(lease.credentialVersion).toBe('v1');
    expect(refresher.calls).toBe(0);
    expect(store.load(ref)?.revision).toBe(1);
  });

  it('refreshes an expired token once and persists rotation', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const lease = await mgr.getLease(ref, 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer new-at');
    expect(refresher.calls).toBe(1);
    const stored = store.load(ref);
    expect(stored?.state).toBe('ready');
    expect(stored?.value).toMatchObject({ accessToken: 'new-at', refreshToken: 'new-rt' });
    expect(stored?.credentialVersion).not.toBe('v1');
    expect(stored?.revision).toBe(3); // intent commit + result commit
  });

  it('single-flights concurrent refreshes', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const leases = await Promise.all(Array.from({ length: 5 }, () => mgr.getLease(ref, 'bearer')));
    expect(refresher.calls).toBe(1);
    expect(new Set(leases.map((l) => l.credentialVersion)).size).toBe(1);
  });

  it('caller cancellation abandons the wait but the refresh still persists', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord());
    let release!: (v: RefreshResult) => void;
    const gate = new Promise<RefreshResult>((r) => { release = r; });
    const refresher: TokenRefresher & { calls: number } = {
      calls: 0,
      async refresh(): Promise<RefreshResult> {
        refresher.calls++;
        return gate;
      },
    };
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const first = mgr.getLease(ref, 'bearer');
    const controller = new AbortController();
    const second = mgr.getLease(ref, 'bearer', { signal: controller.signal });
    // Second caller is queued behind the first transaction; abort it.
    await Promise.resolve();
    controller.abort();
    await expect(second).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(store.load(ref)?.value).toMatchObject({ accessToken: 'old-at' });
    release({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const lease = await first;
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer new-at');
    expect(store.load(ref)?.value).toMatchObject({ accessToken: 'new-at' });
  });

  it('afterUnauthorized with a newer unexpired version uses it without refreshing', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord({ value: { kind: 'oauth', accessToken: 'old-at', refreshToken: 'old-rt', expiresAt: '2027-01-01T00:00:00.000Z' } }));
    const refresher = stubRefresher({ accessToken: 'new-at' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const lease = await mgr.afterUnauthorized(ref, 'stale-version', 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer old-at');
    expect(refresher.calls).toBe(0);
  });

  it('afterUnauthorized with a newer but expired version refreshes normally', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const lease = await mgr.afterUnauthorized(ref, 'stale-version', 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer new-at');
    expect(refresher.calls).toBe(1);
  });

  it('afterUnauthorized with the same version forces one refresh even when unexpired', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord({ value: { kind: 'oauth', accessToken: 'at', refreshToken: 'rt', expiresAt: '2027-01-01T00:00:00.000Z' } }));
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const lease = await mgr.afterUnauthorized(ref, 'v1', 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer new-at');
    expect(refresher.calls).toBe(1);
  });

  it('api keys lease directly and reject on same-version 401', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord({ value: { kind: 'api-key', apiKey: 'k1' } }));
    const mgr = new TokenManager(store, { now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const lease = await mgr.getLease(ref, 'x-api-key');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers['x-api-key']).toBe('k1');
    await expect(mgr.afterUnauthorized(ref, 'v1', 'x-api-key')).rejects.toMatchObject({ code: 'UPSTREAM_AUTH_REJECTED' });
    const newer = await mgr.afterUnauthorized(ref, 'other', 'x-api-key');
    const h2: Record<string, string> = {};
    newer.apply(h2);
    expect(h2['x-api-key']).toBe('k1');
  });

  it('recovers a stale refreshing record to reauth-required and never reuses the token', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord({
      state: 'refreshing',
      refreshAttempt: { id: 'att-1', startedAt: '2026-10-26T19:00:00.000Z' },
    }));
    const refresher = stubRefresher({ accessToken: 'new-at' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_RELOGIN_REQUIRED' });
    expect(refresher.calls).toBe(0);
    const stored = store.load(ref);
    expect(stored?.state).toBe('reauth-required');
    expect(stored?.reauthReason).toBe('refresh_outcome_unknown');
    expect(stored?.value).toBeNull();
  });

  it('holds a failed persist for a save-only retry and never re-refreshes', async () => {
    const store = new FakeStore();
    store.failOnCommitCount = 2; // intent commit ok, result commit fails
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_STORAGE_FAILED' });
    expect(refresher.calls).toBe(1);
    expect(store.load(ref)?.value).toMatchObject({ accessToken: 'old-at' });
    const lease = await mgr.getLease(ref, 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer new-at');
    expect(refresher.calls).toBe(1);
    expect(store.load(ref)?.value).toMatchObject({ accessToken: 'new-at' });
  });

  it('logout drops a remembered pending result instead of resurrecting it', async () => {
    const store = new FakeStore();
    store.failOnCommitCount = 2; // intent commit ok, result commit fails
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_STORAGE_FAILED' });
    expect(refresher.calls).toBe(1);
    // Logout tombstones and changes the version; the pending result's
    // base version no longer matches, so it must be dropped, not applied.
    await store.withExclusive(ref, async (tx) => {
      tx.record.state = 'signed-out';
      tx.record.value = null;
      tx.record.credentialVersion = 'v-logout';
      await tx.commit();
    });
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_RELOGIN_REQUIRED' });
    expect(refresher.calls).toBe(1);
    expect(store.load(ref)?.value).toBeNull();
  });

  it('backs off after a temporary failure and retries after the window', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at' }, { fail: new AuthError('AUTH_TEMPORARY', 'try later') });
    let now = Date.parse('2026-10-26T20:00:00.000Z');
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => now });
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_TEMPORARY' });
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_TEMPORARY' });
    expect(refresher.calls).toBe(1);
    expect(store.load(ref)?.state).toBe('ready');
    now += 61_000;
    const okRefresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgr2 = new TokenManager(store, { refreshers: new Map([['codex', okRefresher]]), now: () => now });
    const lease = await mgr2.getLease(ref, 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer new-at');
  });

  it('rejects no-auth leases, missing refreshers and missing refresh tokens', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord());
    const mgr = new TokenManager(store, { now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    await expect(mgr.getLease(ref, 'none')).rejects.toMatchObject({ code: 'AUTH_CONFIG_INVALID' });
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_CONFIG_INVALID' });
    const store2 = new FakeStore();
    const ref2 = store2.seed(oauthRecord({ value: { kind: 'oauth', accessToken: 'at', expiresAt: '2026-01-01T00:00:00.000Z' } }));
    const mgr2 = new TokenManager(store2, { refreshers: new Map([['codex', stubRefresher({ accessToken: 'x' })]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    await expect(mgr2.getLease(ref2, 'bearer')).rejects.toMatchObject({ code: 'AUTH_RELOGIN_REQUIRED' });
  });

  it('does not deliver a renamed-but-unsynced version until the dir sync succeeds', async () => {
    const store = new FakeStore();
    store.writeBeforeThrowOnCommitCount = 2; // intent ok, result rename lands, dir fsync fails
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_STORAGE_FAILED' });
    expect(refresher.calls).toBe(1);
    expect(store.load(ref)?.value).toMatchObject({ accessToken: 'new-at' });
    store.failSync = true;
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_STORAGE_FAILED' });
    expect(refresher.calls).toBe(1);
    store.failSync = false;
    const lease = await mgr.getLease(ref, 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer new-at');
    expect(refresher.calls).toBe(1);
  });

  it('a second manager syncs before delivering a version it never delivered', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgrA = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const leaseA = await mgrA.getLease(ref, 'bearer');
    const hA: Record<string, string> = {};
    leaseA.apply(hA);
    expect(hA.authorization).toBe('Bearer new-at');
    // Manager B never held the pending result: without a dir sync it
    // would deliver the renamed-but-unsynced version straight away.
    store.failSync = true;
    const mgrB = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    await expect(mgrB.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_STORAGE_FAILED' });
    expect(refresher.calls).toBe(1);
    store.failSync = false;
    const leaseB = await mgrB.getLease(ref, 'bearer');
    const hB: Record<string, string> = {};
    leaseB.apply(hB);
    expect(hB.authorization).toBe('Bearer new-at');
    // A repeat delivery of the same version needs no second sync.
    const leaseB2 = await mgrB.getLease(ref, 'bearer');
    const hB2: Record<string, string> = {};
    leaseB2.apply(hB2);
    expect(hB2.authorization).toBe('Bearer new-at');
  });

  it('does not inherit the old expiry when a refresh returns none', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const lease = await mgr.getLease(ref, 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer new-at');
    const stored = store.load(ref);
    const value = stored?.value as { kind: 'oauth'; expiresAt?: string };
    expect(value.expiresAt).toBeUndefined();
    const lease2 = await mgr.getLease(ref, 'bearer');
    const headers2: Record<string, string> = {};
    lease2.apply(headers2);
    expect(headers2.authorization).toBe('Bearer new-at');
    expect(refresher.calls).toBe(1);
  });

  it('blocks config-error refresh re-attempts for the same version', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'x' }, { fail: new AuthError('AUTH_CONFIG_INVALID', 'bad client') });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    for (let i = 0; i < 3; i++) {
      await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_CONFIG_INVALID' });
    }
    expect(refresher.calls).toBe(1);
  });

  it('normalizes a reconcile commit failure to AUTH_STORAGE_FAILED', async () => {
    const store = new FakeStore();
    store.failOnCommitCount = 2;
    const ref = store.seed(oauthRecord());
    const refresher = stubRefresher({ accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: '2027-01-01T00:00:00.000Z' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_STORAGE_FAILED' });
    store.failOnCommitCount = 3; // the reconcile save-only commit
    await expect(mgr.getLease(ref, 'bearer')).rejects.toMatchObject({ code: 'AUTH_STORAGE_FAILED' });
    expect(refresher.calls).toBe(1);
  });

  it('shutdown returns within its bound even with a fixed credential clock', async () => {
    const store = new FakeStore();
    store.blockWithExclusive = true;
    const ref = store.seed(oauthRecord());
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', stubRefresher({ accessToken: 'x' })]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const pending = mgr.getLease(ref, 'bearer');
    pending.catch(() => {});
    const started = Date.now();
    await mgr.shutdown(5);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('uses a token with no expiry until a 401, and refuses signed-out records', async () => {
    const store = new FakeStore();
    const ref = store.seed(oauthRecord({ value: { kind: 'oauth', accessToken: 'at', refreshToken: 'rt' } }));
    const refresher = stubRefresher({ accessToken: 'new-at' });
    const mgr = new TokenManager(store, { refreshers: new Map([['codex', refresher]]), now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    const lease = await mgr.getLease(ref, 'bearer');
    const headers: Record<string, string> = {};
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer at');
    expect(refresher.calls).toBe(0);
    const store2 = new FakeStore();
    const ref2 = store2.seed(oauthRecord({ state: 'signed-out', value: null }));
    const mgr2 = new TokenManager(store2, { now: () => Date.parse('2026-10-26T20:00:00.000Z') });
    await expect(mgr2.getLease(ref2, 'bearer')).rejects.toMatchObject({ code: 'AUTH_RELOGIN_REQUIRED' });
  });
});
