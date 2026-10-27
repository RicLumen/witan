/**
 * Per-credential locking (S3 consult verdict, Q3; round-1 fix P1-3).
 *
 * Two layers, both required:
 * - In-process keyed mutex: Node's single thread does not prevent
 *   interleaving across `await`, so two callers could read the same old
 *   refresh token before either persists. The mutex serializes the whole
 *   transaction (read → intent → refresh → commit), not just the fetch.
 * - Cross-process advisory lock: a unix-domain socket bound at a stable
 *   path per credential (never the credential file itself — it gets
 *   replaced by rename). The kernel closes a holder's socket on process
 *   death, including SIGKILL, so a crashed holder never blocks recovery:
 *   a contender that finds a socket file it cannot connect to knows the
 *   holder is dead, unlinks the stale file and binds. This is the OS
 *   advisory lock the design requires — not a placeholder file whose
 *   stale state needs operator deletion, and not unsafe stale reaping
 *   (a live holder always answers the connect probe).
 *   Lock acquisition times out with AUTH_BUSY; there is no lockless
 *   fallback.
 */
import { createConnection, createServer } from 'node:net';
import { mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { AuthError } from './errors.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** True when a live process holds the socket at `path`. Probes connect then disconnect. */
async function probeAlive(socketPath) {
    return new Promise((resolve) => {
        const client = createConnection(socketPath);
        client.once('connect', () => { client.end(); resolve(true); });
        client.once('error', () => resolve(false));
    });
}
class SocketLock {
    server;
    socketPath;
    released = false;
    constructor(server, socketPath) {
        this.server = server;
        this.socketPath = socketPath;
    }
    static async acquire(socketPath, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const server = createServer();
            // Liveness probes connect and disconnect immediately; ignore them.
            server.on('connection', (sock) => { sock.end(); });
            try {
                await new Promise((resolve, reject) => {
                    server.once('error', reject);
                    server.listen(socketPath, resolve);
                });
                return new SocketLock(server, socketPath);
            }
            catch (err) {
                const code = err.code;
                if (code !== 'EADDRINUSE')
                    throw err;
                if (await probeAlive(socketPath)) {
                    if (Date.now() >= deadline) {
                        throw new AuthError('AUTH_BUSY', 'credential is locked by another process');
                    }
                    await sleep(10);
                    continue;
                }
                // Stale socket file: the holder is dead (its socket is closed).
                // Unlink and retry; a racing contender may win the bind first,
                // in which case the next loop iteration probes it as live.
                try {
                    unlinkSync(socketPath);
                }
                catch { /* already gone */ }
                if (Date.now() >= deadline) {
                    throw new AuthError('AUTH_BUSY', 'credential is locked by another process');
                }
            }
        }
    }
    release() {
        if (this.released)
            return;
        this.released = true;
        try {
            this.server.close();
        }
        catch { /* already closed */ }
        try {
            unlinkSync(this.socketPath);
        }
        catch { /* already gone */ }
    }
}
/**
 * Owns the locks directory and serializes per-credential work across
 * processes (socket lock) and within this process (keyed mutex chain).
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
            const socketLock = await SocketLock.acquire(join(this.locksDir, `${id}.sock`), this.timeoutMs);
            try {
                return await fn();
            }
            finally {
                socketLock.release();
            }
        }
        finally {
            release();
            if (this.tails.get(id) === chained)
                this.tails.delete(id);
        }
    }
}
