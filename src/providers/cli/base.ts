/** Managed CLI processes. Empty cwd is hygiene, not a restricted-read boundary. */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AIProvider, ChatMessage, ProviderStatus, ProviderCallOptions, ProviderReply } from '../types.js';
import { abortError, currentSignal, delay, throwIfAborted, withoutAbortSignal } from '../../utils/cancellation.js';
import { DEFAULT_CALL_TIMEOUT_MS } from '../deadline.js';

export interface CliProviderOptions {
  name: string;
  binary: string;
  binEnvVar?: string;
  model?: string;
  /**
   * Resolved native reasoning-effort value bound at construction
   * (runtime spec §1). Immutable per instance; transports WITH an
   * encoding channel encode it inside chat(). Availability probes
   * never carry it (they run `--version`, bypassing buildArgs).
   */
  effectiveReasoningEffort?: string;
  /** Explicit directories remain caller-owned. */
  cwd?: string;
  /** Defaults to 10 minutes; 0 disables the request deadline. */
  timeoutMs?: number;
}

const TERM_GRACE_MS = 500;
const KILL_GRACE_MS = 1500;

interface ManagedProcess {
  stop: (reason: Error) => Promise<void>;
  finished: Promise<unknown>;
}
class CliCleanupError extends Error {
  constructor(message: string) { super(message); this.name = 'CliCleanupError'; }
}
const liveChildren = new Set<ManagedProcess>();

/** Register a child `killAllCliChildren` must reap. Returns an unregister function. */
export function trackLiveChild(child: ManagedProcess): () => void {
  liveChildren.add(child);
  return () => { liveChildren.delete(child); };
}

export async function killAllCliChildren(): Promise<void> {
  const children = [...liveChildren];
  const results = await Promise.allSettled(children.map((child) => child.stop(abortError())));
  const finished = await Promise.allSettled(children.map((child) => child.finished));
  const failures = [...results, ...finished.filter((result) => result.status === 'rejected' && result.reason instanceof CliCleanupError)]
    .filter((result) => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map((result) => result.reason), 'CLI process tree cleanup failed');
}

export function liveCliChildCount(): number { return liveChildren.size; }

function treeAlive(child: ChildProcess): boolean {
  if (!child.pid) return false;
  if (process.platform === 'win32') return child.exitCode === null && child.signalCode === null;
  try { process.kill(-child.pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
  if (process.platform === 'linux') {
    // Orphan zombies cannot execute or hold pipes. Their final wait belongs to
    // the OS reaper, not to this process (which is not their parent).
    const namespace = readlinkSync('/proc/self/ns/pid');
    let found = false;
    const running = readdirSync('/proc').some((pid) => {
      if (!/^[0-9]+$/.test(pid)) return false;
      try {
        if (readlinkSync(`/proc/${pid}/ns/pid`) !== namespace) return false;
        const status = readFileSync(`/proc/${pid}/status`, 'utf8');
        const groups = status.match(/^NSpgid:\s+(.+)$/m)?.[1].trim().split(/\s+/);
        if (Number(groups?.at(-1)) !== child.pid) return false;
        found = true;
        return !/^State:\s+[ZX]/m.test(status);
      } catch { return false; }
    });
    // procfs can show host PIDs in a container. NSpgid + namespace inode map
    // groups correctly; lack of visibility must never be taken as proof of exit.
    if (found) return running;
    try { process.kill(-child.pid, 0); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  }
  return true;
}

async function signalTree(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    // taskkill /T is the platform's process-tree adapter. /F is escalation.
    await new Promise<void>((resolve, reject) => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])], { windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => { killer.kill(); reject(new Error('taskkill did not exit')); }, KILL_GRACE_MS);
      killer.on('error', (error) => { clearTimeout(timer); reject(error); });
      killer.on('close', () => { clearTimeout(timer); resolve(); });
    });
    return;
  }
  try { process.kill(-child.pid, signal); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

async function terminateTree(child: ChildProcess): Promise<void> {
  for (const [signal, grace] of [['SIGTERM', TERM_GRACE_MS], ['SIGKILL', KILL_GRACE_MS]] as const) {
    if (!treeAlive(child)) return;
    await signalTree(child, signal);
    const until = Date.now() + grace;
    while (treeAlive(child) && Date.now() < until) await delay(20, undefined);
    if (!treeAlive(child)) return;
  }
  throw new Error(`CLI process tree ${child.pid} could not be reaped after SIGKILL`);
}

export abstract class CliProviderBase implements AIProvider {
  readonly name: string;
  abstract readonly transport: string;
  readonly model: string;
  // These transports cannot prove complete tool/session isolation. Deliberation
  // admission rejects them; vendor flags below are only additional hygiene.
  readonly toolPolicy: 'sandboxed' | 'unknown' = 'unknown';
  protected readonly binary: string;
  protected readonly effectiveReasoningEffort?: string;
  protected readonly cwd: string;
  protected readonly timeoutMs: number;
  private readonly ownsCwd: boolean;
  private disposed = false;
  private disposal?: Promise<void>;
  private cleanupFailure?: Error;
  private readonly processes = new Set<ManagedProcess>();

  constructor(opts: CliProviderOptions) {
    this.name = opts.name;
    this.binary = opts.binEnvVar && process.env[opts.binEnvVar] ? process.env[opts.binEnvVar]! : opts.binary;
    this.model = opts.model ?? '';
    this.effectiveReasoningEffort = opts.effectiveReasoningEffort;
    this.ownsCwd = opts.cwd === undefined;
    this.cwd = opts.cwd ?? mkdtempSync(join(tmpdir(), 'witan-delib-'));
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  protected abstract buildArgs(): string[];
  protected abstract parseOutput(output: string): string;

  async chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string> {
    return this.runCli(this.buildPrompt(messages, systemPrompt), currentSignal(options?.signal));
  }

  /**
   * CLI receipts are always unknown-basis: CLI stdout carries no
   * reliable model or usage fields, so nothing is fabricated. One
   * attempt only — this delegates to chat(), never runs the CLI twice.
   */
  async chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply> {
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

  protected buildPrompt(messages: ChatMessage[], systemPrompt?: string): string {
    const parts: string[] = [];
    if (systemPrompt) parts.push(`System instructions:\n${systemPrompt}`);
    for (const message of messages) parts.push(`${message.role === 'assistant' ? 'Assistant' : 'User'}:\n${message.content}`);
    return parts.join('\n\n');
  }

  protected async runCli(prompt: string, signal = currentSignal()): Promise<string> {
    const result = await this.runProcess(this.buildArgs(), prompt, this.timeoutMs, signal);
    if (result.code !== 0) throw new Error(`${this.binary} exited ${result.code}: ${result.error.slice(0, 500)}`);
    return this.parseOutput(result.output);
  }

  private async runProcess(args: string[], prompt: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number | null; output: string; error: string }> {
    throwIfAborted(signal);
    if (this.disposed) throw new Error(`${this.name}: provider is disposed`);
    const child = spawn(this.binary, args, {
      cwd: this.cwd, detached: process.platform !== 'win32', windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    let error = '';
    let failure: Error | undefined;
    let code: number | null = null;
    let closed = false;
    let close!: () => void;
    const closedPromise = new Promise<void>((resolve) => { close = resolve; });
    let interrupt!: () => void;
    const interrupted = new Promise<void>((resolve) => { interrupt = resolve; });
    let termination: Promise<void> | undefined;
    const reap = (): Promise<void> => {
      if (!termination) {
        // Run cleanup outside the cancelled context so it can finish reaping.
        termination = withoutAbortSignal(() => terminateTree(child));
        void termination.then(interrupt, (cleanupError) => {
          failure = new CliCleanupError(`${failure?.message ?? this.binary}; cleanup failed: ${(cleanupError as Error).message}`);
          interrupt();
        });
      }
      return termination;
    };
    const stop = (reason: Error): Promise<void> => { failure ??= reason; return reap(); };
    const onAbort = () => { void stop(abortError(signal)).catch(() => {}); };
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { error += chunk.toString(); });
    child.on('error', (err) => { failure ??= new Error(`${this.binary} not available: ${err.message}`); });
    child.on('close', (exitCode) => { code = exitCode; closed = true; close(); });
    child.on('exit', () => {
      // A parent can exit while descendants still own its stdout/stderr pipes.
      // Reap the group on exit instead of waiting for close until the deadline.
      if (treeAlive(child)) void reap().catch(() => {});
    });
    child.stdin.on('error', (err) => { void stop(new Error(`${this.binary} stdin error: ${err.message}`)).catch(() => {}); });
    const timer = timeoutMs > 0 ? setTimeout(() => {
      void stop(new Error(`${this.binary} timed out after ${timeoutMs}ms`)).catch(() => {});
    }, timeoutMs) : undefined;
    signal?.addEventListener('abort', onAbort, { once: true });
    const managed: ManagedProcess = { stop, finished: Promise.resolve() };
    this.processes.add(managed);
    liveChildren.add(managed);
    const finished = (async () => {
      try {
        if (signal?.aborted) onAbort();
        else {
          try { child.stdin.end(prompt); } catch (err) {
            void stop(new Error(`${this.binary} failed to write prompt: ${(err as Error).message}`)).catch(() => {});
          }
        }
        await Promise.race([closedPromise, interrupted]);
        if (termination) await termination.catch(() => {});
        else if (treeAlive(child)) await withoutAbortSignal(() => terminateTree(child));
        if (termination && !treeAlive(child)) {
          // Some descendants/hosts delay stream EOF after the OS confirms the
          // whole group has exited. Close our pipe handles before awaiting close.
          child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        }
        if (!closed) {
          await new Promise<void>((resolve, reject) => {
            const exitTimer = setTimeout(() => reject(new CliCleanupError(`${failure?.message ?? this.binary}; process pipes did not close after termination`)), KILL_GRACE_MS);
            void closedPromise.then(() => { clearTimeout(exitTimer); resolve(); });
          });
        }
        if (failure) throw failure;
        return { code, output, error };
      } catch (err) {
        if (err instanceof CliCleanupError) this.cleanupFailure = err;
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (this.cleanupFailure) {
          child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.unref();
        }
        this.processes.delete(managed);
        liveChildren.delete(managed);
      }
    })();
    managed.finished = finished;
    return finished;
  }

  async checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus> {
    const signal = currentSignal(options?.signal);
    try {
      const result = await this.runProcess(['--version'], undefined, 10000, signal);
      return result.code === 0 ? {
        available: true,
        detail: `binary ok: ${result.output.trim().slice(0, 80)} (login/quota not verified by --version; CLI transports need verified restricted-read evidence for deliberation)`,
      } : { available: false, reason: 'error', detail: `${this.binary} --version failed` };
    } catch (err) {
      throwIfAborted(signal);
      return { available: false, reason: (err as NodeJS.ErrnoException).message.includes('not available') ? 'not_installed' : 'error', detail: (err as Error).message };
    }
  }

  dispose(): Promise<void> {
    this.disposed = true;
    return this.disposal ??= (async () => {
      const children = [...this.processes];
      const stopped = await Promise.allSettled(children.map((child) => child.stop(abortError())));
      const finished = await Promise.allSettled(children.map((child) => child.finished));
      const failures = [...stopped, ...finished.filter((result) => result.status === 'rejected' && result.reason instanceof CliCleanupError)]
        .filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (this.cleanupFailure) failures.push(this.cleanupFailure);
      if (failures.length) throw new AggregateError(failures, `Provider process cleanup failed: ${failures.map((error) => (error as Error).message).join('; ')}`);
      if (this.ownsCwd) rmSync(this.cwd, { recursive: true, force: true });
    })();
  }
}

export type { ChildProcess };
