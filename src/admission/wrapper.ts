/**
 * Restricted-read wrapper (spec §5): runs a CLI inside an unprivileged
 * Linux sandbox built on `unshare` (user + mount + pid namespaces; bwrap
 * is not installed on the host VM and is not required).
 *
 * Filesystem view inside the sandbox, in setup order:
 *  1. sensitive host trees (real $HOME, repo, state dir) are covered with
 *     empty tmpfs — the model cannot read them even with a Read tool;
 *  2. the CLI install tree is re-bound read-only (it may live under a
 *     covered tree, e.g. ~/.npm-global) — `binaryDir` plus any `keepDirs`
 *     (explicitly listed install subtrees, e.g. the npm-global tree a
 *     shim binary execs into); keepDirs must never contain a covered tree;
 *  3. the published docs dir is bound read-only onto <tempDir>/docs;
 *  4. the temp dir is recursively bound over /tmp (rbind, so the docs
 *     submount travels with it) — host /tmp is fully hidden and each call
 *     sees only its own temp dir, with docs at /tmp/docs;
 *  5. /proc is covered with empty tmpfs (a fresh proc mount is EPERM in
 *     this environment; covering is fail-closed — if a CLI proves to need
 *     /proc, that is a follow-up, not a silent fallback) and /dev/shm is
 *     covered.
 * The CLI's cwd is /tmp/docs. Env is scrubbed to an allowlist: the
 * proxy URL travels in env, credentials never do (the host-side proxy
 * holds them, spec §5 auth zone). Backend missing -> failIfUnavailable:
 * throw, never silently run unsandboxed.
 *
 * Mount-flag note (empirically established on this VM): one-step
 * `mount --bind -o ro` fails with EPERM on the remount step, while the
 * two-step form (bind, then `mount -o remount,ro,bind`) succeeds. All
 * read-only binds below use the two-step form.
 */
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { abortError, currentSignal, delay, throwIfAborted } from '../utils/cancellation.js';

export interface WrapperLayout {
  /** Host path of the published docs dir (already populated by the publisher). */
  docsDir: string;
  /** Host path of the per-call private temp dir (bound to /tmp inside). */
  tempDir: string;
  /** Real host $HOME (covered). */
  homeDir: string;
  /** Additional host trees to cover (repo, state dir). Must already exist; the caller filters. */
  coverDirs: string[];
  /** Host dir containing the CLI binary (re-bound read-only). Must not
   * contain any covered/kept tree or the temp dir: plain binds do not
   * replicate submounts, so an ancestor binaryDir bound after the covers
   * would shadow them (and staging mkdir would fail inside it). */
  binaryDir: string;
  /**
   * Additional host trees re-bound read-only AFTER covering (CLI install
   * subtrees that live under a covered tree, e.g. ~/.npm-global when the
   * binary is a shim that execs into it). A keepDir must exist, must not
   * live under /tmp, and must not contain (or equal) any covered tree —
   * otherwise it would re-expose what covering hid. Kept trees hold
   * trusted CLI code, same as the read-only system view; they do not
   * expand the model's Read surface, which the CLI's own working-directory
   * restriction confines.
   */
  keepDirs?: string[];
}

export interface RestrictedReadCallOptions {
  /** Absolute host path of the CLI binary. */
  binary: string;
  /** CLI argv (without the binary itself). */
  args: string[];
  layout: WrapperLayout;
  /** Env var carrying the proxy URL (default ANTHROPIC_BASE_URL for claude-code). */
  proxyEnvVar?: string;
  /** Host-side proxy URL, e.g. http://127.0.0.1:PORT. */
  proxyUrl: string;
  /** Extra allowlisted env vars (no credentials). */
  extraEnv?: Record<string, string>;
  /** Prompt text written to the CLI's stdin (claude-code --print reads stdin). Absent = close stdin immediately. */
  prompt?: string;
  /** Defaults to 10 minutes; 0 disables the request deadline. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RestrictedReadResult {
  code: number | null;
  output: string;
  error: string;
}

/**
 * In-sandbox path of the published docs (always <tempDir>/docs staged,
 * then visible as /tmp/docs after the rbind). Prompts and Read paths
 * inside the sandbox must use this path, never host paths.
 */
export const SANDBOX_DOCS_PATH = '/tmp/docs';
const DOCS_STAGING_NAME = 'docs';
/** Single-quote a shell word (' -> '\''), the only escaping layer (argv is an array, no shell outside). */
export function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** Resolve a binary to an absolute host path (PATH search for bare names); null when not found (fail-closed). */
export function resolveBinaryPath(binary: string): string | null {
  if (binary.includes('/')) {
    try {
      return realpathSync(binary);
    } catch {
      return null;
    }
  }
  const path = process.env.PATH ?? '';
  for (const dir of path.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    if (existsSync(candidate)) {
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return null;
}
/** Resolve `unshare` via PATH; null when the backend is absent (fail-closed). */
export function findUnshare(): string | null {
  const path = process.env.PATH ?? '';
  for (const dir of path.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, 'unshare');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Inner setup script, run as root inside the user namespace. Order matters:
 * cover first, then re-bind exactly the subtrees the CLI needs (install
 * tree, docs staging), then recursively bind the temp dir over /tmp so the
 * docs submount travels with it. Paths come from the layout, never from
 * $HOME inside (spawn env sets HOME to the private temp dir).
 */
export function buildSandboxScript(layout: WrapperLayout, binary: string, args: string[]): string {
  const staging = join(layout.tempDir, DOCS_STAGING_NAME);
  const keeps = layout.keepDirs ?? [];
  const lines = ['set -eu'];
  // Keep sources must be staged BEFORE covering: once a covered tree is a
  // tmpfs, the host keep path underneath it no longer resolves, so a
  // later bind would silently bind the empty tmpfs dir onto itself.
  // Staging lives under tempDir (bound over /tmp only at the end); it
  // holds trusted CLI install trees, same trust as the read-only system view.
  keeps.forEach((dir, i) => {
    const stage = join(layout.tempDir, `.keep-${i}`);
    lines.push(`mkdir -p ${shellQuote(stage)}`);
    lines.push(`mount --bind ${shellQuote(dir)} ${shellQuote(stage)}`);
  });
  for (const dir of [layout.homeDir, ...layout.coverDirs]) {
    lines.push(`mount -t tmpfs tmpfs ${shellQuote(dir)}`);
  }
  keeps.forEach((dir, i) => {
    const stage = join(layout.tempDir, `.keep-${i}`);
    lines.push(`mkdir -p ${shellQuote(dir)}`);
    lines.push(`mount --bind ${shellQuote(stage)} ${shellQuote(dir)}`);
    lines.push(`mount -o remount,ro,bind ${shellQuote(dir)}`);
  });
  lines.push(`mkdir -p ${shellQuote(layout.binaryDir)}`);
  lines.push(`mount --bind ${shellQuote(layout.binaryDir)} ${shellQuote(layout.binaryDir)}`);
  lines.push(`mount -o remount,ro,bind ${shellQuote(layout.binaryDir)}`);
  lines.push(`mkdir -p ${shellQuote(staging)}`);
  lines.push(`mount --bind ${shellQuote(layout.docsDir)} ${shellQuote(staging)}`);
  lines.push(`mount -o remount,ro,bind ${shellQuote(staging)}`);
  lines.push(`mount --rbind ${shellQuote(layout.tempDir)} /tmp`);
  lines.push('mount -t tmpfs tmpfs /proc');
  lines.push('mount -t tmpfs tmpfs /dev/shm');
  lines.push(`cd ${shellQuote(SANDBOX_DOCS_PATH)}`);
  lines.push(`exec ${shellQuote(binary)} ${args.map(shellQuote).join(' ')}`.trimEnd());
  return lines.join('\n');
}

/** Full unshare argv: namespaces + fork + kill-child + inner shell script. */
export function buildUnshareArgs(unshareBin: string, layout: WrapperLayout, binary: string, args: string[]): string[] {
  return [
    '--user', '--map-root-user', '--mount', '--pid', '--fork', '--kill-child',
    '/bin/sh', '-c', buildSandboxScript(layout, binary, args),
  ];
}

/** Scrubbed spawn env: minimal PATH, private HOME, proxy URL, nothing else (no credentials). */
export function buildSandboxEnv(layout: WrapperLayout, proxyEnvVar: string, proxyUrl: string, extraEnv: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: layout.tempDir,
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    [proxyEnvVar]: proxyUrl,
    ...extraEnv,
  };
}

const TERM_GRACE_MS = 500;
const KILL_GRACE_MS = 1500;

/** True when a is b or an ancestor directory of b (trailing slashes ignored). */
function isAncestorOrEqual(a: string, b: string): boolean {
  const norm = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p);
  const na = norm(a);
  const nb = norm(b);
  return na === nb || nb.startsWith(na.endsWith('/') ? na : na + '/');
}
/** True when a is a strict ancestor of b (not equal). */
function isStrictAncestor(a: string, b: string): boolean {
  return a !== b && isAncestorOrEqual(a, b);
}

export async function runRestrictedRead(options: RestrictedReadCallOptions): Promise<RestrictedReadResult> {
  const signal = currentSignal(options.signal);
  throwIfAborted(signal);
  const unshareBin = findUnshare();
  if (!unshareBin) throw new Error('restricted-read wrapper requires `unshare` (util-linux), which is not available; refusing to run unsandboxed (failIfUnavailable)');
  // The sandbox binds tempDir over /tmp: a binary stored under /tmp would be
  // hidden from itself at exec time. Fail closed instead of running blind.
  if (options.binary === '/tmp' || options.binary.startsWith('/tmp/')) {
    throw new Error('restricted-read binary must not live under /tmp (hidden by the sandbox bind); install it elsewhere');
  }
  // keepDirs guards (fail-closed): a kept tree that re-exposes a covered
  // tree, or that /tmp would hide, silently defeats the sandbox.
  for (const dir of options.layout.keepDirs ?? []) {
    if (!existsSync(dir)) throw new Error(`restricted-read keepDir does not exist: ${dir}`);
    if (dir === '/tmp' || dir.startsWith('/tmp/')) {
      throw new Error(`restricted-read keepDir must not live under /tmp (hidden by the sandbox bind): ${dir}`);
    }
    for (const covered of [options.layout.homeDir, ...options.layout.coverDirs]) {
      if (isAncestorOrEqual(dir, covered)) {
        throw new Error(`restricted-read keepDir ${dir} must not contain covered tree ${covered}`);
      }
    }
  }
  // binaryDir guards: plain binds do NOT replicate submounts, so a
  // binaryDir bound after the covers/keeps would shadow them if it
  // contains them (and staging mkdir would fail if it contains tempDir).
  // A binary inside a covered tree is the intended case (rebound after
  // covering); the reverse nesting is a configuration error.
  for (const covered of [options.layout.homeDir, ...options.layout.coverDirs]) {
    if (isAncestorOrEqual(options.layout.binaryDir, covered)) {
      throw new Error(`restricted-read binaryDir ${options.layout.binaryDir} must not contain covered tree ${covered} (a plain bind would shadow the cover)`);
    }
  }
  for (const kept of options.layout.keepDirs ?? []) {
    if (isStrictAncestor(options.layout.binaryDir, kept)) {
      throw new Error(`restricted-read binaryDir ${options.layout.binaryDir} must not contain kept tree ${kept} (a plain bind would shadow the keep)`);
    }
  }
  if (isAncestorOrEqual(options.layout.binaryDir, options.layout.tempDir)) {
    throw new Error(`restricted-read binaryDir ${options.layout.binaryDir} must not contain the temp dir ${options.layout.tempDir}`);
  }
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  const proxyEnvVar = options.proxyEnvVar ?? 'ANTHROPIC_BASE_URL';
  const child = spawn(unshareBin, buildUnshareArgs(unshareBin, options.layout, options.binary, options.args), {
    cwd: options.layout.tempDir,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildSandboxEnv(options.layout, proxyEnvVar, options.proxyUrl, options.extraEnv),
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
  const killGroup = async (sig: 'SIGTERM' | 'SIGKILL'): Promise<void> => {
    if (!child.pid) return;
    try { process.kill(-child.pid, sig); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
    }
  };
  const terminate = async (): Promise<void> => {
    for (const [sig, grace] of [['SIGTERM', TERM_GRACE_MS], ['SIGKILL', KILL_GRACE_MS]] as const) {
      if (child.exitCode !== null) return;
      await killGroup(sig);
      const until = Date.now() + grace;
      while (child.exitCode === null && Date.now() < until) await delay(20, undefined);
      if (child.exitCode !== null) return;
    }
    throw new Error('restricted-read child could not be reaped after SIGKILL');
  };
  let termination: Promise<void> | undefined;
  const stop = (reason: Error): Promise<void> => {
    failure ??= reason;
    termination ??= terminate().then(interrupt, (err) => { failure = new Error(`${failure?.message ?? 'restricted-read'}; cleanup failed: ${(err as Error).message}`); interrupt(); });
    return termination;
  };
  const onAbort = () => { void stop(abortError(signal)).catch(() => {}); };
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { error += chunk.toString(); });
  child.on('error', (err) => { failure ??= new Error(`unshare not available: ${err.message}`); });
  child.on('close', (exitCode) => { code = exitCode; closed = true; close(); });
  child.stdin.on('error', (err) => { void stop(new Error(`restricted-read stdin error: ${err.message}`)).catch(() => {}); });
  const timer = timeoutMs > 0 ? setTimeout(() => { void stop(new Error(`restricted-read timed out after ${timeoutMs}ms`)).catch(() => {}); }, timeoutMs) : undefined;
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    else {
      try {
        child.stdin.end(options.prompt);
      } catch (err) {
        void stop(new Error(`restricted-read failed to write prompt: ${(err as Error).message}`)).catch(() => {});
      }
    }
    await Promise.race([closedPromise, interrupted]);
    if (termination) await termination.catch(() => {});
    if (!closed) {
      await new Promise<void>((resolve, reject) => {
        const exitTimer = setTimeout(() => reject(new Error(`${failure?.message ?? 'restricted-read'}; process pipes did not close after termination`)), KILL_GRACE_MS);
        void closedPromise.then(() => { clearTimeout(exitTimer); resolve(); });
      });
    }
    if (failure) throw failure;
    return { code, output, error };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.unref();
  }
}
