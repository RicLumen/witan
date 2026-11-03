import { describe, expect, it } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

  it('returns AUTH_BUSY when the flock lock is held past the timeout', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir, { lockTimeoutMs: 50 });
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      // The holder needs a generous timeout: acquiring now spawns a
      // Node helper, and Node startup alone can exceed 50ms under
      // load. The contender keeps the short timeout (its flock
      // attempts fail fast without ever running the helper).
      const store2 = new CredentialStore(dir, { lockTimeoutMs: 5000 });
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let acquired = false;
      const holder = store2.withExclusive(ref, async () => { acquired = true; await held; });
      for (let i = 0; i < 100 && !acquired; i++) await new Promise((r) => setTimeout(r, 10));
      expect(acquired).toBe(true);
      await expect(store.withExclusive(ref, async () => {})).rejects.toMatchObject({ code: 'AUTH_BUSY' });
      expect(store.load(ref)?.revision).toBe(1);
      release();
      await holder;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lock loss fails the caller fast and refuses the background commit', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      const lockPath = join(dir, 'locks', `${ref.id}.lock`);
      // Find holder processes by scanning /proc cmdlines for the lock
      // path (flock) or the lock id (commit helper). Linux-only, like
      // flock itself. The test process's own cmdline never contains
      // the random lock path or id.
      const findHolders = (): number[] => {
        const out: number[] = [];
        for (const name of readdirSync('/proc')) {
          if (!/^\d+$/.test(name)) continue;
          try {
            const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8');
            if (cmd.includes(lockPath) || cmd.includes(`--lock-id${String.fromCharCode(0)}${ref.id}`)) out.push(Number(name));
          } catch { /* exited between readdir and read */ }
        }
        return out;
      };
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => { releaseGate = r; });
      let entered!: () => void;
      const enteredP = new Promise<void>((r) => { entered = r; });
      // The transaction mutates, then waits: if lock loss did not
      // guard the commit, the mutation would persist after release.
      // Kill only after the callback has entered, so the kill cannot
      // land in the acquire-retry phase instead.
      const txPromise = store.withExclusive(ref, async (tx) => {
        entered();
        (tx.record.value as { apiKey: string }).apiKey = 'k2';
        await gate;
      });
      await enteredP;
      const holders = findHolders();
      expect(holders.length).toBeGreaterThan(0);
      for (const pid of holders) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      await expect(txPromise).rejects.toMatchObject({ code: 'AUTH_LOCK_LOST' });
      // A new transaction can acquire immediately, and the killed
      // transaction persisted nothing.
      releaseGate();
      await new Promise((r) => setTimeout(r, 20));
      await expect(store.withExclusive(ref, async () => {})).resolves.toBeUndefined();
      expect(store.load(ref)?.value).toMatchObject({ apiKey: 'k1' });
      expect(store.load(ref)?.revision).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('release cleans up a surviving helper when flock dies first', async () => {
    const dir = tmpRoot();
    const scanHolders = (): { flock: number[]; helper: number[] } => {
      const out = { flock: [] as number[], helper: [] as number[] };
      for (const name of readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        try {
          const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8');
          if (cmd.includes(join(dir, 'locks', `${refId}.lock`))) out.flock.push(Number(name));
          if (cmd.includes(`--lock-id${String.fromCharCode(0)}${refId}`)) out.helper.push(Number(name));
        } catch { /* exited between readdir and read */ }
      }
      return out;
    };
    let refId = '';
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      refId = ref.id;
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => { releaseGate = r; });
      let entered!: () => void;
      const enteredP = new Promise<void>((r) => { entered = r; });
      const txPromise = store.withExclusive(ref, async () => {
        entered();
        await gate;
      });
      await enteredP;
      const holders = scanHolders();
      expect(holders.helper.length).toBeGreaterThan(0);
      expect(holders.flock.length).toBeGreaterThan(0);
      // Stop the helper, then kill ONLY flock: the old release
      // resolved on flock's exit and left the stopped helper holding
      // the lock forever. The fixed release waits for the helper's
      // stdout to close and group-kills after 500ms.
      for (const pid of holders.helper) process.kill(pid, 'SIGSTOP');
      for (const pid of holders.flock) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      await expect(txPromise).rejects.toMatchObject({ code: 'AUTH_LOCK_LOST' });
      releaseGate();
      await new Promise((r) => setTimeout(r, 900));
      await expect(store.withExclusive(ref, async () => {})).resolves.toBeUndefined();
    } finally {
      // Best effort: never leave a stopped helper behind on failure.
      try {
        const holders = scanHolders();
        for (const pid of [...holders.flock, ...holders.helper]) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        }
      } catch { /* /proc unavailable */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a commit that mutates during the helper round trip still persists the mutation', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      await store.withExclusive(ref, async (tx) => {
        (tx.record.value as { apiKey: string }).apiKey = 'first';
        const pending = tx.commit();
        // Mutation during the helper round trip: the commit's
        // snapshot was taken at call time, so 'first' is what gets
        // sent, and the final auto-commit persists 'second'.
        (tx.record.value as { apiKey: string }).apiKey = 'second';
        await pending;
      });
      expect(store.load(ref)?.value).toMatchObject({ apiKey: 'second' });
      expect(store.load(ref)?.revision).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('concurrent commits in one transaction get distinct revisions', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      // No microtask yields: the reviewer's no-tick probe. Each
      // commit() snapshots at call time, so 'a' and 'b' are distinct
      // commits even though both queued runs execute afterwards.
      await store.withExclusive(ref, async (tx) => {
        (tx.record.value as { apiKey: string }).apiKey = 'a';
        const p1 = tx.commit();
        (tx.record.value as { apiKey: string }).apiKey = 'b';
        const p2 = tx.commit();
        await Promise.all([p1, p2]);
      });
      expect(store.load(ref)?.value).toMatchObject({ apiKey: 'b' });
      expect(store.load(ref)?.revision).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('same-content queued commits write only once', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      // The reviewer's round-7 probe: the second commit's call-time
      // snapshot carries the pre-first-commit revision, so without
      // revision normalization it looks changed and writes 'a' a
      // second time (revision 3). Identical content must not rewrite.
      await store.withExclusive(ref, async (tx) => {
        (tx.record.value as { apiKey: string }).apiKey = 'a';
        const p1 = tx.commit();
        const p2 = tx.commit(); // no mutation between the two calls
        await Promise.all([p1, p2]);
      });
      expect(store.load(ref)?.value).toMatchObject({ apiKey: 'a' });
      expect(store.load(ref)?.revision).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unawaited commit followed by return does not double-write', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      await store.withExclusive(ref, async (tx) => {
        (tx.record.value as { apiKey: string }).apiKey = 'a';
        tx.commit(); // deliberately not awaited; the op returns now
      });
      expect(store.load(ref)?.value).toMatchObject({ apiKey: 'a' });
      expect(store.load(ref)?.revision).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('three queued commits keep the middle snapshot', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      await store.withExclusive(ref, async (tx) => {
        (tx.record.value as { apiKey: string }).apiKey = 'a';
        const p1 = tx.commit();
        await Promise.resolve();
        (tx.record.value as { apiKey: string }).apiKey = 'b';
        const p2 = tx.commit();
        await Promise.resolve();
        (tx.record.value as { apiKey: string }).apiKey = 'c';
        const p3 = tx.commit();
        await Promise.all([p1, p2, p3]);
      });
      expect(store.load(ref)?.value).toMatchObject({ apiKey: 'c' });
      expect(store.load(ref)?.revision).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a commit to a stopped helper times out and frees the lock', async () => {
    const dir = tmpRoot();
    let refId = '';
    try {
      const store = new CredentialStore(dir, { commitTimeoutMs: 300 });
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      refId = ref.id;
      await expect(store.withExclusive(ref, async (tx) => {
        const helpers: number[] = [];
        for (const name of readdirSync('/proc')) {
          if (!/^\d+$/.test(name)) continue;
          try {
            if (readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(`--lock-id${String.fromCharCode(0)}${ref.id}`)) helpers.push(Number(name));
          } catch { /* exited */ }
        }
        expect(helpers.length).toBeGreaterThan(0);
        for (const pid of helpers) process.kill(pid, 'SIGSTOP');
        (tx.record.value as { apiKey: string }).apiKey = 'k2';
        await tx.commit();
      })).rejects.toMatchObject({ code: 'AUTH_LOCK_LOST' });
      // The timeout killed the holder group, so the lock is free and
      // the failed commit persisted nothing.
      await expect(store.withExclusive(ref, async () => {})).resolves.toBeUndefined();
      expect(store.load(ref)?.value).toMatchObject({ apiKey: 'k1' });
    } finally {
      try {
        for (const name of readdirSync('/proc')) {
          if (!/^\d+$/.test(name)) continue;
          try {
            if (readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(`--lock-id${String.fromCharCode(0)}${refId}`)) {
              try { process.kill(Number(name), 'SIGKILL'); } catch { /* gone */ }
            }
          } catch { /* exited */ }
        }
      } catch { /* /proc unavailable */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a lock file left by a dead holder does not block (flock anchor is never stale)', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      // Post-SIGKILL filesystem state: a leftover anchor file. With
      // flock the file is only an anchor — the kernel lock died with
      // the holder, so acquisition succeeds with no cleanup race.
      const lockPath = join(dir, 'locks', `${ref.id}.lock`);
      writeFileSync(lockPath, 'stale');
      expect(existsSync(lockPath)).toBe(true);
      await expect(store.withExclusive(ref, async () => {})).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never lets two contenders hold the lock at once when racing a stale file', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      // Separate managers: no shared in-process mutex, only the flock
      // lock stands between the contenders. Each acquisition spawns
      // a Node helper, so 20 rounds need a generous test timeout
      // under parallel-test load (see the timeout on this test).
      let current = 0;
      let max = 0;
      const critical = async () => {
        current++;
        max = Math.max(max, current);
        await new Promise((r) => setTimeout(r, 5));
        current--;
      };
      for (let round = 0; round < 20; round++) {
        // A leftover anchor file from a dead holder: harmless under
        // flock, and must never let two contenders overlap.
        writeFileSync(join(dir, 'locks', `${ref.id}.lock`), 'stale');
        const storeA = new CredentialStore(dir);
        const storeB = new CredentialStore(dir);
        await Promise.all([
          storeA.withExclusive(ref, critical),
          storeB.withExclusive(ref, critical),
        ]);
      }
      expect(max).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('creates missing parents at 0700 and leaves an existing parent mode alone', () => {
    const dir = tmpRoot();
    try {
      const auth = join(dir, 'no-witan', 'auth');
      const store = new CredentialStore(auth);
      expect(lstatSync(join(dir, 'no-witan')).isDirectory()).toBe(true);
      expect(lstatSync(join(dir, 'no-witan')).mode & 0o777).toBe(0o700);
      expect(lstatSync(auth).mode & 0o777).toBe(0o700);
      expect(lstatSync(join(auth, 'credentials')).mode & 0o777).toBe(0o700);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      expect(store.load(ref)?.value).toMatchObject({ kind: 'api-key', apiKey: 'k1' });

      const looseParent = join(dir, 'home');
      mkdirSync(looseParent, { mode: 0o755 });
      chmodSync(looseParent, 0o755);
      const child = join(looseParent, 'auth');
      new CredentialStore(child);
      expect(lstatSync(looseParent).mode & 0o777).toBe(0o755);
      expect(lstatSync(child).mode & 0o777).toBe(0o700);

      const link = join(dir, 'linked-home');
      symlinkSync(looseParent, link);
      expect(() => new CredentialStore(join(link, 'fresh-auth'))).toThrow(/parent must not be a symlink/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a symlinked auth root and a wrong-mode auth root', async () => {
    const dir = tmpRoot();
    try {
      const real = join(dir, 'real');
      mkdirSync(real);
      const link = join(dir, 'link');
      symlinkSync(real, link);
      expect(() => new CredentialStore(link)).toThrow(/symlink/);
      const loose = join(dir, 'loose');
      mkdirSync(loose);
      chmodSync(loose, 0o755);
      expect(() => new CredentialStore(loose)).toThrow(/0700/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unknown fields inside refreshAttempt', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = store.create('codex', { kind: 'api-key', apiKey: 'k1' });
      const path = join(dir, 'credentials', `${ref.id}.json`);
      const record = JSON.parse((await import('node:fs')).readFileSync(path, 'utf8')) as Record<string, unknown>;
      record.refreshAttempt = { id: 'att-1', startedAt: '2026-10-26T20:00:00.000Z', extra: true };
      writeFileSync(path, JSON.stringify(record));
      expect(() => store.load(ref)).toThrow(/exactly/);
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

  it('skips POSIX mode assertions on win32 and still refuses them otherwise', () => {
    const dir = tmpRoot();
    try {
      const loose = join(dir, 'loose');
      mkdirSync(loose);
      chmodSync(loose, 0o755);
      expect(() => new CredentialStore(loose)).toThrow(/0700/);
      const win = new CredentialStore(loose, { platform: 'win32' });
      // The skip does not invent an ACL repair: the loose directory stays loose.
      expect(lstatSync(loose).mode & 0o777).toBe(0o755);
      const { ref } = win.create('gemini', { kind: 'api-key', apiKey: 'gk-test' });
      const path = join(loose, 'credentials', `${ref.id}.json`);
      chmodSync(path, 0o644);
      expect(win.load(ref)?.value).toMatchObject({ kind: 'api-key', apiKey: 'gk-test' });

      const tight = join(dir, 'tight');
      const posix = new CredentialStore(tight);
      const created = posix.create('gemini', { kind: 'api-key', apiKey: 'gk-test' });
      chmodSync(join(tight, 'credentials', `${created.ref.id}.json`), 0o644);
      expect(() => posix.load(created.ref)).toThrow(/0600/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
