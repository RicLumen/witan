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
 * the store refuses every commit once the lock is lost.
 *
 * Lock loss, continued (round-4 fix): the round-3 guard is only as
 * fast as Node's event loop. Between the kernel releasing the lock
 * and Node processing the holder's `exit`, a new holder can commit
 * while the stale transaction still passes its in-memory lost check
 * and overwrites the new commit — including tombstoning a fresh
 * credential. No check-then-write, PID probe, or version re-read
 * closes that window, because the check and the write are separate
 * syscalls. So the holder now PERFORMS the write (see
 * commit-helper.mjs): the parent never writes the credential file
 * directly. Once the holder is dead there is no write path left, so
 * a stale transaction's commit fails with AUTH_LOCK_LOST instead of
 * landing — the commit is inseparable from lock ownership.
 * Precise scope (round-5 K8 correction): the guarantee is LOCAL
 * commit safety, not that a refresher cannot START during the delay
 * window — it can, and its result commit is then refused, so the new
 * holder's commit stands. A refresh already sent before the loss is
 * unrecallable by any design; the loser's failure tombstone cannot
 * persist because its commit goes through the dead holder.
 * Release kills the whole holder process group, not just the flock
 * wrapper: the lock fd is inherited by the helper, so killing flock
 * alone leaves a stopped helper holding the lock.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthError } from './errors.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The commit helper sits next to this file, in src/ and in dist/. */
const helperPath = fileURLToPath(new URL('./commit-helper.mjs', import.meta.url));
class FlockLock {
    child;
    commitTimeoutMs;
    released = false;
    lost = false;
    stdoutClosed = false;
    abort = new AbortController();
    lostPromiseField;
    lostReject;
    lineBuf = '';
    ready = false;
    readyResolve;
    pendingAcks = [];
    constructor(child, commitTimeoutMs) {
        this.child = child;
        this.commitTimeoutMs = commitTimeoutMs;
        // Loss listeners arm at construction, which happens synchronously
        // inside the READY line handler (see acquire): no gap between
        // grant and arming. The loss promise itself is created lazily
        // (see lostPromise): discarded attempts never own one, so no
        // unobserved rejection can surface in test runners.
        child.once('exit', () => this.markLost());
        child.once('error', () => this.markLost());
        child.stdout.on('data', (d) => this.onStdout(d));
        child.stdout.on('close', () => {
            // The write end closes only once BOTH flock and the helper are
            // gone (flock holds its copy open while alive), so this is the
            // helper-death signal release() waits for — not flock's exit.
            this.stdoutClosed = true;
            this.markLost();
        });
        // A write to a dead holder's stdin raises EPIPE; the write
        // callback in commit() reports it, but the stream still needs an
        // error listener or Node throws.
        child.stdin.on('error', () => { });
    }
    markLost() {
        if (this.lost)
            return;
        this.lost = true;
        this.abort.abort();
        this.lostReject?.(new AuthError('AUTH_LOCK_LOST', 'credential lock lost during transaction'));
        const pending = this.pendingAcks.splice(0);
        for (const p of pending)
            p.reject(new AuthError('AUTH_LOCK_LOST', 'credential lock lost during commit'));
    }
    /** Terminate the whole holder group (flock + helper). */
    killGroup() {
        try {
            if (this.child.pid !== undefined)
                process.kill(-this.child.pid, 'SIGKILL');
            else
                this.child.kill('SIGKILL');
        }
        catch { /* already gone */ }
    }
    get signal() {
        return this.abort.signal;
    }
    isLost() {
        return this.lost;
    }
    /** Created on first access (by withLock's race) so discarded attempts own none. */
    get lostPromise() {
        if (this.lostPromiseField === undefined) {
            this.lostPromiseField = new Promise((_resolve, reject) => {
                this.lostReject = reject;
                if (this.lost)
                    reject(new AuthError('AUTH_LOCK_LOST', 'credential lock lost during transaction'));
            });
        }
        return this.lostPromiseField;
    }
    onStdout(d) {
        this.lineBuf += d.toString();
        let idx;
        while ((idx = this.lineBuf.indexOf('\n')) !== -1) {
            const line = this.lineBuf.slice(0, idx);
            this.lineBuf = this.lineBuf.slice(idx + 1);
            if (!this.ready) {
                // Exact match: a substring test would accept NOT_READY and
                // similar text (round-5 non-blocking note, fixed anyway).
                if (line === 'READY') {
                    this.ready = true;
                    this.readyResolve?.(this);
                }
                continue;
            }
            const ack = this.pendingAcks.shift();
            if (ack === undefined)
                continue;
            if (line === 'OK')
                ack.resolve();
            else if (line.startsWith('ERR '))
                ack.reject(new AuthError('AUTH_STORAGE_FAILED', `credential commit failed: ${line.slice(4)}`));
            else
                ack.reject(new AuthError('AUTH_STORAGE_FAILED', 'credential commit got an unexpected reply'));
        }
    }
    /**
     * Write through the holder: the request goes to the helper's stdin
     * and only its ack confirms the write. A dead holder cannot ack, so
     * a stale transaction's commit fails here instead of overwriting a
     * new holder's commit.
     *
     * Bounded (round-5 fix): without a deadline, a live-but-silent
     * helper would hang the transaction forever — and release, which
     * runs only after the transaction ends, would never get to kill
     * it, stalling the manager's in-process queue too. On timeout the
     * holder group is killed and the commit fails as lock-lost.
     * Precise meaning (round-6 K12): timeout means UNCONFIRMED, not
     * "definitely not written" — a rename completed just before the
     * ack was lost still leaves a complete new version on disk. The
     * kill only guarantees no FURTHER write from this holder; the
     * next transaction re-reads whatever the disk holds.
     */
    commit(path, content) {
        if (this.lost || this.released) {
            return Promise.reject(new AuthError('AUTH_LOCK_LOST', 'credential lock lost before commit; refusing to persist'));
        }
        return new Promise((resolve, reject) => {
            let timer;
            const settle = (fn) => {
                if (timer !== undefined)
                    clearTimeout(timer);
                fn();
            };
            const entry = {
                resolve: () => settle(resolve),
                reject: (err) => settle(() => reject(err)),
            };
            this.pendingAcks.push(entry);
            const failWrite = () => {
                const i = this.pendingAcks.indexOf(entry);
                if (i !== -1)
                    this.pendingAcks.splice(i, 1);
                settle(() => reject(new AuthError('AUTH_LOCK_LOST', 'credential lock lost during commit')));
            };
            timer = setTimeout(() => {
                const i = this.pendingAcks.indexOf(entry);
                if (i !== -1)
                    this.pendingAcks.splice(i, 1);
                this.killGroup();
                this.markLost();
                reject(new AuthError('AUTH_LOCK_LOST', 'credential commit timed out; holder terminated'));
            }, this.commitTimeoutMs);
            timer.unref?.();
            try {
                this.child.stdin.write(`${JSON.stringify({ path, content })}\n`, (err) => {
                    if (err !== undefined && err !== null)
                        failWrite();
                });
            }
            catch {
                failWrite();
            }
        });
    }
    static async acquire(lockPath, lockId, timeoutMs, commitTimeoutMs) {
        // flock creates the anchor if missing; create it explicitly so a
        // missing file is never confused with a spawn failure.
        try {
            const fd = openSync(lockPath, 'a', 0o600);
            closeSync(fd);
        }
        catch (err) {
            throw new AuthError('AUTH_CONFIG_INVALID', `credential lock file could not be created: ${err.message}`);
        }
        if (!existsSync(helperPath)) {
            throw new AuthError('AUTH_CONFIG_INVALID', 'credential commit helper is missing; rebuild the package');
        }
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            // Detached so the release backup can kill the whole holder
            // process group (flock + helper), not just the flock wrapper.
            // process.execPath is the running Node binary, so the helper
            // never depends on PATH.
            const child = spawn('flock', ['--exclusive', '--nonblock', lockPath, process.execPath, helperPath, '--lock-id', lockId], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
            const lock = new FlockLock(child, commitTimeoutMs);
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
                lock.readyResolve = (l) => finish(l);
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
            // Group kill: a wedged helper would otherwise survive as an
            // orphan holding the lock and block every retry.
            lock.killGroup();
            if (result === 'noflock') {
                throw new AuthError('AUTH_CONFIG_INVALID', 'flock is required for credential locking but is not installed');
            }
            if (result === 'timeout' || Date.now() >= deadline) {
                throw new AuthError('AUTH_BUSY', 'credential is locked by another process');
            }
            await sleep(10);
        }
    }
    /**
     * Release the lock and wait until it is actually free. The signal
     * is the helper's stdout closing (both flock and the helper gone):
     * flock's exit alone must NOT resolve — the helper can outlive
     * flock while still holding the lock fd, and resolving on flock's
     * exit would cancel the group-kill backup and leave the helper
     * holding the lock forever (round-5 P1). After 500ms without a
     * close, the whole group is killed. The 5000ms hard fallback only
     * stops WAITING (round-6 K11): it does not prove the holder died
     * or the lock freed — if a holder were truly unkillable, safety
     * still rests on the kernel flock, and a successor may see
     * AUTH_BUSY.
     */
    release() {
        if (this.released)
            return Promise.resolve();
        this.released = true;
        try {
            this.child.stdin.end();
        }
        catch { /* already gone */ }
        if (this.stdoutClosed)
            return Promise.resolve();
        return new Promise((resolve) => {
            let timer;
            let hardTimer;
            let done = false;
            const finish = () => {
                if (done)
                    return;
                done = true;
                if (timer !== undefined)
                    clearTimeout(timer);
                if (hardTimer !== undefined)
                    clearTimeout(hardTimer);
                resolve();
            };
            this.child.stdout.once('close', finish);
            timer = setTimeout(() => {
                // Group kill: the lock fd is inherited by the helper, so
                // killing the flock wrapper alone leaves a stopped helper
                // holding the lock. The close event after the kill resolves.
                this.killGroup();
            }, 500);
            timer.unref?.();
            hardTimer = setTimeout(finish, 5000);
            hardTimer.unref?.();
        });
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
    commitTimeoutMs;
    constructor(locksDir, options = {}) {
        this.locksDir = locksDir;
        this.timeoutMs = options.lockTimeoutMs ?? 10000;
        this.commitTimeoutMs = options.commitTimeoutMs ?? 10000;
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
            const flockLock = await FlockLock.acquire(join(this.locksDir, `${id}.lock`), id, this.timeoutMs, this.commitTimeoutMs);
            try {
                // Race the transaction against lock loss: the caller fails
                // fast with AUTH_LOCK_LOST. The commit itself goes through
                // the holder (see lock.commit), so even a stale transaction
                // that resumes after the loss cannot persist — its write has
                // no live holder to perform it.
                return await Promise.race([fn(flockLock), flockLock.lostPromise]);
            }
            finally {
                await flockLock.release();
            }
        }
        finally {
            release();
            if (this.tails.get(id) === chained)
                this.tails.delete(id);
        }
    }
}
