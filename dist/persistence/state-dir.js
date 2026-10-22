/**
 * State directory resolution, volatile opt-in, and the single-writer
 * lock (spec: docs/architecture/persistence.md — one writer per state
 * directory, shared by the MCP server and quota-consuming CLI runs;
 * last-writer-wins was explicitly rejected).
 */
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fsyncDir } from './durable-fs.js';
export function resolveStateDir(env = process.env) {
    return env.WITAN_STATE_DIR ?? join(homedir(), '.witan', 'state');
}
export function isVolatileOptIn(env = process.env) {
    return env.WITAN_STATE_VOLATILE === '1';
}
export class StateLock {
    lockPath;
    pid;
    released = false;
    constructor(lockPath, pid) {
        this.lockPath = lockPath;
        this.pid = pid;
    }
    static acquire(dir) {
        const lockPath = join(dir, 'lock');
        let fd;
        try {
            fd = openSync(lockPath, 'wx', 0o600);
        }
        catch (err) {
            if (err.code === 'EEXIST') {
                let holder = 'unknown pid';
                try {
                    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
                    if (typeof parsed.pid === 'number')
                        holder = `pid ${parsed.pid}`;
                }
                catch { /* unreadable lock file — report it as held */ }
                throw new Error(`witan state directory is locked by ${holder} (lock file: ${lockPath}). ` +
                    'Only one witan process may write state at a time. If that process is gone, delete the lock file and retry.');
            }
            throw err;
        }
        // P2-3: if anything after the exclusive create fails, remove the
        // lock file we just created — acquire() must never leave a stale
        // lock behind on its own failure path.
        try {
            const payload = JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + '\n';
            writeFileSync(fd, payload, 'utf8');
            fsyncSync(fd);
        }
        catch (err) {
            try {
                closeSync(fd);
            }
            catch { /* already failing */ }
            try {
                unlinkSync(lockPath);
            }
            catch { /* best effort cleanup */ }
            throw err;
        }
        closeSync(fd);
        try {
            fsyncDir(dir);
        }
        catch (err) {
            try {
                unlinkSync(lockPath);
            }
            catch { /* best effort cleanup */ }
            throw err;
        }
        return new StateLock(lockPath, process.pid);
    }
    release() {
        if (this.released)
            return;
        this.released = true;
        try {
            const parsed = JSON.parse(readFileSync(this.lockPath, 'utf8'));
            if (parsed.pid === this.pid)
                unlinkSync(this.lockPath);
        }
        catch {
            // Already gone or unreadable — nothing safe to remove.
        }
    }
}
