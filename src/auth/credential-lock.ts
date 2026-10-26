/**
 * Per-credential locking (S3 consult verdict, Q3).
 *
 * Two layers, both required:
 * - In-process keyed mutex: Node's single thread does not prevent
 *   interleaving across `await`, so two callers could read the same old
 *   refresh token before either persists. The mutex serializes the whole
 *   transaction (read → intent → refresh → commit), not just the fetch.
 * - Cross-process file lock: a separate, stable lock file per credential
 *   (never the credential file itself — it gets replaced by rename).
 *   Lock acquisition times out with AUTH_BUSY; there is no lockless
 *   fallback, and no stale-holder reaping (a dead holder's lock file is
 *   removed by the operator, same as the state-dir lock).
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fsyncDir } from '../persistence/durable-fs.js';
import { AuthError } from './errors.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface CredentialLockOptions {
  /** Milliseconds to wait for the file lock before AUTH_BUSY. Default 10000. */
  lockTimeoutMs?: number;
}

class FileLock {
  private released = false;

  private constructor(
    private readonly lockPath: string,
    private readonly pid: number
  ) {}

  static async acquire(lockPath: string, timeoutMs: number): Promise<FileLock> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let fd: number;
      try {
        fd = openSync(lockPath, 'wx', 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if (Date.now() >= deadline) {
          throw new AuthError('AUTH_BUSY', 'credential is locked by another process');
        }
        await sleep(10);
        continue;
      }
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + '\n', 'utf8');
        fsyncSync(fd);
      } catch (err) {
        try { closeSync(fd); } catch { /* already failing */ }
        try { unlinkSync(lockPath); } catch { /* best effort cleanup */ }
        throw err;
      }
      closeSync(fd);
      try {
        fsyncDir(join(lockPath, '..'));
      } catch (err) {
        try { unlinkSync(lockPath); } catch { /* best effort cleanup */ }
        throw err;
      }
      return new FileLock(lockPath, process.pid);
    }
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      const parsed = JSON.parse(readFileSync(this.lockPath, 'utf8')) as { pid?: unknown };
      if (parsed.pid === this.pid) unlinkSync(this.lockPath);
    } catch {
      // Already gone or unreadable — nothing safe to remove.
    }
  }
}

/**
 * Owns the locks directory and serializes per-credential work across
 * processes (file lock) and within this process (keyed mutex chain).
 */
export class CredentialLockManager {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly timeoutMs: number;

  constructor(
    private readonly locksDir: string,
    options: CredentialLockOptions = {}
  ) {
    this.timeoutMs = options.lockTimeoutMs ?? 10000;
    mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  }

  async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const cur = new Promise<void>((r) => { release = r; });
    const chained = prev.then(() => cur);
    this.tails.set(id, chained);
    await prev.catch(() => {});
    try {
      const fileLock = await FileLock.acquire(join(this.locksDir, `${id}.lock`), this.timeoutMs);
      try {
        return await fn();
      } finally {
        fileLock.release();
      }
    } finally {
      release();
      if (this.tails.get(id) === chained) this.tails.delete(id);
    }
  }
}
