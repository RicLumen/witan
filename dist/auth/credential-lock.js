/**
 * Per-credential locking (S3 consult verdict, Q3; round-2 fix: the
 * socket design is replaced, see below).
 *
 * Two layers, both required:
 * - In-process keyed mutex: Node's single thread does not prevent
 *   interleaving across `await`, so two callers could read the same old
 *   refresh token before either persists. The mutex serializes the whole
 *   transaction (read → intent → refresh → commit), not just the fetch.
 * - Cross-process advisory lock: flock(1) on a STABLE lock file
 *   `<locks>/<id>.lock`, held by a child process. The file is never
 *   created-and-deleted per acquisition and never unlinked, so there is
 *   no stale-cleanup race at all: the kernel owns exclusion, and
 *   releases it when the holder dies — including SIGKILL of the parent
 *   (the child's stdin pipe closes, cat sees EOF and exits, flock
 *   releases) and SIGKILL of the child itself.
 *
 * Why not the previous socket design: a unix-socket lock needs a
 * contender to remove a dead holder's socket file, but a probe result
 * goes stale the moment another contender binds: contender B probes
 * (dead), contender A binds, B then renames/unlinks A's live socket
 * and binds too — two holders (round-2 finding, reproduced
 * deterministically). An atomic rename does not fix it, because the
 * rename still acts on a stale probe result. flock has no probe and
 * no removal: the file is only ever an anchor.
 *
 * Acquisition proof is positive, not timing-based: the child prints
 * READY to stdout only after flock grants the lock (flock runs the
 * command only once it holds). A child that exits without READY means
 * the lock is held elsewhere. Lock acquisition times out with
 * AUTH_BUSY; there is no lockless fallback. A missing flock binary is
 * AUTH_CONFIG_INVALID, loud.
 *
 * Lock loss (round-3 fix): a child that dies AFTER READY would leave
 * the parent's transaction running without exclusion — a new contender
 * could acquire and run concurrently. So the lock carries a loss
 * signal: any post-READY child exit aborts it, withLock races the
 * transaction against it (caller fails fast with AUTH_LOCK_LOST), and
 * the store refuses every commit once the lock is lost. A background
 * transaction can therefore never persist after losing the lock; its
 * only observable effect is a refresh send the provider's rotation
 * already serializes (one winner, the loser fails invalid_grant and —
 * because its commit is refused — cannot tombstone the winner's
 * credential). Release kills the whole holder process group, not just
 * the flock wrapper: the lock fd is inherited by cat, so killing flock
 * alone leaves a stopped cat holding the lock.
 */
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { AuthError } from './errors.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class FlockLock {
    child;
    released = false;
    lost = false;
    abort = new AbortController();
    /** Rejects with AUTH_LOCK_LOST when the holder child dies after acquisition. */
    lostPromise;
    constructor(child) {
        this.child = child;
        this.lostPromise = new Promise((_resolve, reject) => {
            this.abort.signal.addEventListener('abort', () => {
                reject(new AuthError('AUTH_LOCK_LOST', 'credential lock lost during transaction'));
            }, { once: true });
        });
        // Armed at construction, which happens synchronously inside the
        // READY handler (see acquire): no gap between grant and arming,
        // and no lock object — hence no dangling lostPromise — for
        // discarded attempts. An unobserved lostPromise rejection would
        // surface as an unhandled rejection in test runners.
        const onLost = () => {
            if (this.lost)
                return;
            this.lost = true;
            this.abort.abort();
        };
        child.once('exit', onLost);
        child.once('error', onLost);
    }
    get signal() {
        return this.abort.signal;
    }
    isLost() {
        return this.lost;
    }
    static async acquire(lockPath, timeoutMs) {
        // flock creates the anchor if missing; create it explicitly so a
        // missing file is never confused with a spawn failure.
        try {
            const fd = openSync(lockPath, 'a', 0o600);
            closeSync(fd);
        }
        catch (err) {
            throw new AuthError('AUTH_CONFIG_INVALID', `credential lock file could not be created: ${err.message}`);
        }
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            // Detached so the release backup can kill the whole holder
            // process group (flock + cat), not just the flock wrapper.
            const child = spawn('flock', ['--exclusive', '--nonblock', lockPath, 'sh', '-c', 'echo READY; exec cat'], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
            const result = await new Promise((resolve) => {
                let done = false;
                let timer;
                const finish = (r) => {
                    if (done)
                        return;
                    done = true;
                    if (timer !== undefined)
                        clearTimeout(timer);
                    resolve(r);
                };
                let buf = '';
                child.stdout.on('data', (d) => {
                    buf += d.toString();
                    // Construct the lock synchronously here: its loss listeners
                    // arm in the same handler that observes the grant, so no
                    // exit can slip between READY and arming.
                    if (buf.includes('READY'))
                        finish(new FlockLock(child));
                });
                child.once('exit', () => finish('exited'));
                child.once('error', (err) => {
                    finish(err.code === 'ENOENT' ? 'noflock' : 'exited');
                });
                const remaining = deadline - Date.now();
                if (remaining <= 0)
                    finish('timeout');
                else {
                    timer = setTimeout(() => finish('timeout'), remaining);
                    timer.unref?.();
                }
            });
            if (result instanceof FlockLock)
                return result;
            try {
                child.kill('SIGKILL');
            }
            catch { /* already gone */ }
            if (result === 'noflock') {
                throw new AuthError('AUTH_CONFIG_INVALID', 'flock is required for credential locking but is not installed');
            }
            if (result === 'timeout' || Date.now() >= deadline) {
                throw new AuthError('AUTH_BUSY', 'credential is locked by another process');
            }
            await sleep(10);
        }
    }
    release() {
        if (this.released)
            return;
        this.released = true;
        // EOF on stdin ends cat, which ends flock and releases the lock.
        try {
            this.child.stdin.end();
        }
        catch { /* already gone */ }
        const child = this.child;
        const timer = setTimeout(() => {
            // Group kill: the lock fd is inherited by cat, so killing the
            // flock wrapper alone leaves a stopped cat holding the lock.
            try {
                if (child.pid !== undefined)
                    process.kill(-child.pid, 'SIGKILL');
                else
                    child.kill('SIGKILL');
            }
            catch { /* already gone */ }
        }, 500);
        timer.unref?.();
    }
}
/**
 * Owns the locks directory and serializes per-credential work across
 * processes (flock child) and within this process (keyed mutex chain).
 */
export class CredentialLockManager {
    locksDir;
    tails = new Map();
    timeoutMs;
    constructor(locksDir, options = {}) {
        this.locksDir = locksDir;
        this.timeoutMs = options.lockTimeoutMs ?? 10000;
        mkdirSync(locksDir, { recursive: true, mode: 0o700 });
    }
    async withLock(id, fn) {
        const prev = this.tails.get(id) ?? Promise.resolve();
        let release;
        const cur = new Promise((r) => { release = r; });
        const chained = prev.then(() => cur);
        this.tails.set(id, chained);
        await prev.catch(() => { });
        try {
            const flockLock = await FlockLock.acquire(join(this.locksDir, `${id}.lock`), this.timeoutMs);
            try {
                // Race the transaction against lock loss: the caller fails
                // fast with AUTH_LOCK_LOST, and the store refuses every commit
                // once the lock is lost, so a background transaction can never
                // persist after losing exclusion. (The background work itself
                // cannot be cancelled mid-flight in JS; the commit guard is
                // what makes the loss unobservable in effects.)
                return await Promise.race([fn(flockLock), flockLock.lostPromise]);
            }
            finally {
                flockLock.release();
            }
        }
        finally {
            release();
            if (this.tails.get(id) === chained)
                this.tails.delete(id);
        }
    }
}
