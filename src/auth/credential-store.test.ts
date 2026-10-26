import { describe, expect, it } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialStore } from './credential-store.js';
import { AuthError } from './errors.js';

const tmpRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'witan-auth-'));
  return dir;
};

describe('S3 credential store', () => {
  it('creates a 0600 record and inspects metadata without secrets', () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref, record } = store.create('codex', {
        kind: 'oauth', accessToken: 'at-secret', refreshToken: 'rt-secret',
        accountId: 'acc-1', expiresAt: '2026-10-28T07:44:00.000Z',
      });
      expect(record.revision).toBe(1);
      const path = join(dir, 'credentials', `${ref.id}.json`);
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
      const meta = store.inspect(ref);
      expect(meta).toMatchObject({ providerProfile: 'codex', state: 'ready', hasRefreshToken: true });
      expect(JSON.stringify(meta)).not.toContain('at-secret');
      expect(JSON.stringify(meta)).not.toContain('rt-secret');
      const loaded = store.load(ref);
      expect(loaded?.value).toMatchObject({ kind: 'oauth', accessToken: 'at-secret' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('commits mutations with a revision bump and skips unchanged writes', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      await store.withExclusive(ref, async (tx) => {
        tx.record.state = 'refreshing';
        tx.record.refreshAttempt = { id: 'att-1', startedAt: '2026-10-26T20:00:00.000Z' };
      });
      expect(store.load(ref)?.revision).toBe(2);
      expect(store.load(ref)?.state).toBe('refreshing');
      await store.withExclusive(ref, async () => {});
      expect(store.load(ref)?.revision).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mid-transaction commits are visible immediately and survive a later throw', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      await expect(store.withExclusive(ref, async (tx) => {
        tx.record.state = 'refreshing';
        tx.record.refreshAttempt = { id: 'att-1', startedAt: '2026-10-26T20:00:00.000Z' };
        await tx.commit();
        // A lock-free read sees the committed intent even mid-transaction.
        expect(store.load(ref)?.state).toBe('refreshing');
        expect(store.load(ref)?.revision).toBe(2);
        throw new Error('refresh failed after intent');
      })).rejects.toThrow('refresh failed after intent');
      expect(store.load(ref)?.state).toBe('refreshing');
      expect(store.load(ref)?.revision).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('commit is a no-op when nothing changed', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      await store.withExclusive(ref, async (tx) => {
        await tx.commit();
      });
      expect(store.load(ref)?.revision).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes nothing when the transaction throws', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      await expect(store.withExclusive(ref, async () => {
        throw new Error('boom');
      })).rejects.toThrow('boom');
      expect(store.load(ref)?.revision).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent transactions without lost updates', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      await Promise.all(Array.from({ length: 10 }, () =>
        store.withExclusive(ref, async (tx) => {
          const v = tx.record.value;
          if (v !== null && v.kind === 'api-key') {
            v.apiKey = `k${Number(v.apiKey.slice(1)) + 1}`;
          }
        })));
      expect(store.load(ref)?.value).toMatchObject({ apiKey: 'k11' });
      expect(store.load(ref)?.revision).toBe(11);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects symlinks, wrong modes and malformed records', () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      const path = join(dir, 'credentials', `${ref.id}.json`);
      chmodSync(path, 0o644);
      expect(() => store.load(ref)).toThrow(AuthError);
      chmodSync(path, 0o600);
      writeFileSync(path, JSON.stringify({ schemaVersion: 1, revision: 1, credentialVersion: 'v', providerProfile: 'codex', state: 'ready', value: { kind: 'api-key', apiKey: 'k1', smuggled: true } }));
      expect(() => store.load(ref)).toThrow(/unknown api-key field/);
      writeFileSync(path, '{not json');
      expect(() => store.load(ref)).toThrow(/not valid JSON/);
      const target = join(dir, 'target.json');
      writeFileSync(target, JSON.stringify({ schemaVersion: 1, revision: 1, credentialVersion: 'v', providerProfile: 'codex', state: 'ready', value: null }));
      const linkPath = join(dir, 'credentials', 'link.json');
      symlinkSync(target, linkPath);
      expect(() => store.load({ store: 'witan', id: 'link' })).toThrow(/symlink/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns AUTH_BUSY when the file lock is held past the timeout', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir, { lockTimeoutMs: 50 });
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      writeFileSync(join(dir, 'locks', `${ref.id}.lock`), JSON.stringify({ pid: 999999 }) + '\n');
      await expect(store.withExclusive(ref, async () => {})).rejects.toMatchObject({ code: 'AUTH_BUSY' });
      expect(store.load(ref)?.revision).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws CREDENTIAL_NOT_FOUND for missing refs', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const ref = { store: 'witan' as const, id: 'nope' };
      expect(() => store.inspect(ref)).toThrowError(AuthError);
      await expect(store.withExclusive(ref, async () => {})).rejects.toMatchObject({ code: 'CREDENTIAL_NOT_FOUND' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unsafe credential ids before touching the filesystem', () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      expect(() => store.load({ store: 'witan', id: '../escape' })).toThrow(/unsafe shape/);
      expect(existsSync(join(dir, 'escape.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
