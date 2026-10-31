/** Managed CLI processes. Empty cwd is hygiene, not a restricted-read boundary. */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortError, currentSignal, delay, throwIfAborted, withoutAbortSignal } from '../../utils/cancellation.js';
import { DEFAULT_CALL_TIMEOUT_MS } from '../deadline.js';
const TERM_GRACE_MS = 500;
const KILL_GRACE_MS = 1500;
class CliCleanupError extends Error {
    constructor(message) { super(message); this.name = 'CliCleanupError'; }
}
const liveChildren = new Set();
/** Register a child `killAllCliChildren` must reap. Returns an unregister function. */
export function trackLiveChild(child) {
    liveChildren.add(child);
    return () => { liveChildren.delete(child); };
}
export async function killAllCliChildren() {
    const children = [...liveChildren];
    const results = await Promise.allSettled(children.map((child) => child.stop(abortError())));
    const finished = await Promise.allSettled(children.map((child) => child.finished));
    const failures = [...results, ...finished.filter((result) => result.status === 'rejected' && result.reason instanceof CliCleanupError)]
        .filter((result) => result.status === 'rejected');
    if (failures.length)
        throw new AggregateError(failures.map((result) => result.reason), 'CLI process tree cleanup failed');
}
export function liveCliChildCount() { return liveChildren.size; }
function treeAlive(child) {
    if (!child.pid)
        return false;
    if (process.platform === 'win32')
        return child.exitCode === null && child.signalCode === null;
    try {
        process.kill(-child.pid, 0);
    }
    catch (error) {
        if (error.code === 'ESRCH')
            return false;
        throw error;
    }
    if (process.platform === 'linux') {
        // Orphan zombies cannot execute or hold pipes. Their final wait belongs to
        // the OS reaper, not to this process (which is not their parent).
        const namespace = readlinkSync('/proc/self/ns/pid');
        let found = false;
        const running = readdirSync('/proc').some((pid) => {
            if (!/^[0-9]+$/.test(pid))
                return false;
            try {
                if (readlinkSync(`/proc/${pid}/ns/pid`) !== namespace)
                    return false;
                const status = readFileSync(`/proc/${pid}/status`, 'utf8');
                const groups = status.match(/^NSpgid:\s+(.+)$/m)?.[1].trim().split(/\s+/);
                if (Number(groups?.at(-1)) !== child.pid)
                    return false;
                found = true;
                return !/^State:\s+[ZX]/m.test(status);
            }
            catch {
                return false;
            }
        });
        // procfs can show host PIDs in a container. NSpgid + namespace inode map
        // groups correctly; lack of visibility must never be taken as proof of exit.
        if (found)
            return running;
        try {
            process.kill(-child.pid, 0);
            return true;
        }
        catch (error) {
            if (error.code === 'ESRCH')
                return false;
            throw error;
        }
    }
    return true;
}
async function signalTree(child, signal) {
    if (!child.pid)
        return;
    if (process.platform === 'win32') {
        // taskkill /T is the platform's process-tree adapter. /F is escalation.
        await new Promise((resolve, reject) => {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])], { windowsHide: true, stdio: 'ignore' });
            const timer = setTimeout(() => { killer.kill(); reject(new Error('taskkill did not exit')); }, KILL_GRACE_MS);
            killer.on('error', (error) => { clearTimeout(timer); reject(error); });
            killer.on('close', () => { clearTimeout(timer); resolve(); });
        });
        return;
    }
    try {
        process.kill(-child.pid, signal);
    }
    catch (error) {
        if (error.code !== 'ESRCH')
            throw error;
    }
}
async function terminateTree(child) {
    for (const [signal, grace] of [['SIGTERM', TERM_GRACE_MS], ['SIGKILL', KILL_GRACE_MS]]) {
        if (!treeAlive(child))
            return;
        await signalTree(child, signal);
        const until = Date.now() + grace;
        while (treeAlive(child) && Date.now() < until)
            await delay(20, undefined);
        if (!treeAlive(child))
            return;
    }
    throw new Error(`CLI process tree ${child.pid} could not be reaped after SIGKILL`);
}
export class CliProviderBase {
    name;
    model;
    // These transports cannot prove complete tool/session isolation. Deliberation
    // admission rejects them; vendor flags below are only additional hygiene.
    toolPolicy = 'unknown';
    binary;
    effectiveReasoningEffort;
    cwd;
    timeoutMs;
    ownsCwd;
    disposed = false;
    disposal;
    cleanupFailure;
    processes = new Set();
    constructor(opts) {
        this.name = opts.name;
        this.binary = opts.binEnvVar && process.env[opts.binEnvVar] ? process.env[opts.binEnvVar] : opts.binary;
        this.model = opts.model ?? '';
        this.effectiveReasoningEffort = opts.effectiveReasoningEffort;
        this.ownsCwd = opts.cwd === undefined;
        this.cwd = opts.cwd ?? mkdtempSync(join(tmpdir(), 'witan-delib-'));
        this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    }
    async chat(messages, systemPrompt, options) {
        return this.runCli(this.buildPrompt(messages, systemPrompt), currentSignal(options?.signal));
    }
    /**
     * CLI receipts are always unknown-basis: CLI stdout carries no
     * reliable model or usage fields, so nothing is fabricated. One
     * attempt only — this delegates to chat(), never runs the CLI twice.
     */
    async chatWithReceipt(messages, systemPrompt, options) {
        const text = await this.chat(messages, systemPrompt, options);
        return {
            text,
            receipt: {
                requestedModel: this.model,
                reportedModel: null,
                usage: { basis: 'unknown' },
                source: 'unknown',
            },
        };
    }
    buildPrompt(messages, systemPrompt) {
        const parts = [];
        if (systemPrompt)
            parts.push(`System instructions:\n${systemPrompt}`);
        for (const message of messages)
            parts.push(`${message.role === 'assistant' ? 'Assistant' : 'User'}:\n${message.content}`);
        return parts.join('\n\n');
    }
    async runCli(prompt, signal = currentSignal()) {
        const result = await this.runProcess(this.buildArgs(), prompt, this.timeoutMs, signal);
        if (result.code !== 0)
            throw new Error(`${this.binary} exited ${result.code}: ${result.error.slice(0, 500)}`);
        return this.parseOutput(result.output);
    }
    async runProcess(args, prompt, timeoutMs, signal) {
        throwIfAborted(signal);
        if (this.disposed)
            throw new Error(`${this.name}: provider is disposed`);
        const child = spawn(this.binary, args, {
            cwd: this.cwd, detached: process.platform !== 'win32', windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        let output = '';
        let error = '';
        let failure;
        let code = null;
        let closed = false;
        let close;
        const closedPromise = new Promise((resolve) => { close = resolve; });
        let interrupt;
        const interrupted = new Promise((resolve) => { interrupt = resolve; });
        let termination;
        const reap = () => {
            if (!termination) {
                // Run cleanup outside the cancelled context so it can finish reaping.
                termination = withoutAbortSignal(() => terminateTree(child));
                void termination.then(interrupt, (cleanupError) => {
                    failure = new CliCleanupError(`${failure?.message ?? this.binary}; cleanup failed: ${cleanupError.message}`);
                    interrupt();
                });
            }
            return termination;
        };
        const stop = (reason) => { failure ??= reason; return reap(); };
        const onAbort = () => { void stop(abortError(signal)).catch(() => { }); };
        child.stdout.on('data', (chunk) => { output += chunk.toString(); });
        child.stderr.on('data', (chunk) => { error += chunk.toString(); });
        child.on('error', (err) => { failure ??= new Error(`${this.binary} not available: ${err.message}`); });
        child.on('close', (exitCode) => { code = exitCode; closed = true; close(); });
        child.on('exit', () => {
            // A parent can exit while descendants still own its stdout/stderr pipes.
            // Reap the group on exit instead of waiting for close until the deadline.
            if (treeAlive(child))
                void reap().catch(() => { });
        });
        child.stdin.on('error', (err) => { void stop(new Error(`${this.binary} stdin error: ${err.message}`)).catch(() => { }); });
        const timer = timeoutMs > 0 ? setTimeout(() => {
            void stop(new Error(`${this.binary} timed out after ${timeoutMs}ms`)).catch(() => { });
        }, timeoutMs) : undefined;
        signal?.addEventListener('abort', onAbort, { once: true });
        const managed = { stop, finished: Promise.resolve() };
        this.processes.add(managed);
        liveChildren.add(managed);
        const finished = (async () => {
            try {
                if (signal?.aborted)
                    onAbort();
                else {
                    try {
                        child.stdin.end(prompt);
                    }
                    catch (err) {
                        void stop(new Error(`${this.binary} failed to write prompt: ${err.message}`)).catch(() => { });
                    }
                }
                await Promise.race([closedPromise, interrupted]);
                if (termination)
                    await termination.catch(() => { });
                else if (treeAlive(child))
                    await withoutAbortSignal(() => terminateTree(child));
                if (termination && !treeAlive(child)) {
                    // Some descendants/hosts delay stream EOF after the OS confirms the
                    // whole group has exited. Close our pipe handles before awaiting close.
                    child.stdin.destroy();
                    child.stdout.destroy();
                    child.stderr.destroy();
                }
                if (!closed) {
                    await new Promise((resolve, reject) => {
                        const exitTimer = setTimeout(() => reject(new CliCleanupError(`${failure?.message ?? this.binary}; process pipes did not close after termination`)), KILL_GRACE_MS);
                        void closedPromise.then(() => { clearTimeout(exitTimer); resolve(); });
                    });
                }
                if (failure)
                    throw failure;
                return { code, output, error };
            }
            catch (err) {
                if (err instanceof CliCleanupError)
                    this.cleanupFailure = err;
                throw err;
            }
            finally {
                if (timer)
                    clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                if (this.cleanupFailure) {
                    child.stdin.destroy();
                    child.stdout.destroy();
                    child.stderr.destroy();
                    child.unref();
                }
                this.processes.delete(managed);
                liveChildren.delete(managed);
            }
        })();
        managed.finished = finished;
        return finished;
    }
    async checkAvailability(options) {
        const signal = currentSignal(options?.signal);
        try {
            const result = await this.runProcess(['--version'], undefined, 10000, signal);
            return result.code === 0 ? {
                available: true,
                detail: `binary ok: ${result.output.trim().slice(0, 80)} (login/quota not verified by --version; CLI transports need verified restricted-read evidence for deliberation)`,
            } : { available: false, reason: 'error', detail: `${this.binary} --version failed` };
        }
        catch (err) {
            throwIfAborted(signal);
            return { available: false, reason: err.message.includes('not available') ? 'not_installed' : 'error', detail: err.message };
        }
    }
    dispose() {
        this.disposed = true;
        return this.disposal ??= (async () => {
            const children = [...this.processes];
            const stopped = await Promise.allSettled(children.map((child) => child.stop(abortError())));
            const finished = await Promise.allSettled(children.map((child) => child.finished));
            const failures = [...stopped, ...finished.filter((result) => result.status === 'rejected' && result.reason instanceof CliCleanupError)]
                .filter((result) => result.status === 'rejected').map((result) => result.reason);
            if (this.cleanupFailure)
                failures.push(this.cleanupFailure);
            if (failures.length)
                throw new AggregateError(failures, `Provider process cleanup failed: ${failures.map((error) => error.message).join('; ')}`);
            if (this.ownsCwd)
                rmSync(this.cwd, { recursive: true, force: true });
        })();
    }
}
