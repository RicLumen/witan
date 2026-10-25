/**
 * Restricted-read wrapper (spec §5): runs a CLI inside an unprivileged
 * Linux sandbox built on `unshare` (user + mount namespaces; bwrap
 * is not installed on the host VM and is not required).
 *
 * Deliberately NO pid namespace: inside a pid ns, binds of a task's own
 * /proc/<pid>/maps read back EACCES (verified empirically, with and
 * without exec — the bind itself is what breaks, not credentials), and
 * Bun-class runtimes abort without readable maps. Without a pid ns the
 * same binds read live. The fake /proc below already hides host pids
 * from /proc readers; the residual of sharing the host pid ns is
 * kill-probing (own-uid pids only, 1 bit per pid, no enumeration via
 * /proc) — documented, not hidden.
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
 *  5. /proc is replaced by a minimal fake tree (a fresh proc mount is
 *     EPERM in this environment, and binding host /proc would leak host
 *     processes): the tree carries only what Bun-class runtimes read at
 *     startup (verified by strace on claude --version): /proc/self/{statm,
 *     maps, cgroup} plus /proc/sys/vm/{overcommit_memory, mmap_min_addr}.
 *     The self-binds use the explicit pid (/proc/$$/...): a bind of the
 *     /proc/self symlink itself reads back ESRCH, while the explicit-pid
 *     bind reads live — and $$ is the setup shell's pid, which the final
 *     exec preserves, so the CLI reads its own data. Plus static
 *     self/cwd (→ /tmp/docs; without it claude reports its working
 *     directory as nonexistent) and self/exe (→ the CLI binary) symlinks,
 *     and a bind of the CLI's own fd directory (Bun canonicalizes paths
 *     by readlinking /proc/self/fd/N; without it claude reports every
 *     directory as nonexistent).
 *     The tree is staged at /tmp/fakeproc after the /tmp rbind (see
 *     buildSandboxScript for why proc-file binds must not live under
 *     tempDir before the docs bind). /dev/shm is covered with empty tmpfs.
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
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { abortError, currentSignal, throwIfAborted } from '../utils/cancellation.js';
import { SecurityFailure } from './security.js';

/**
 * Isolation-establishment failure: the sandbox could not be set up, or
 * the spawn-time snapshot verification failed, so the CLI never ran
 * under the intended restrictions. The provider converts this to a
 * SecurityFailure (run-fatal). Distinct from ordinary run failures
 * (timeouts, I/O errors, the CLI's own non-zero exit), which degrade
 * instead of killing the run.
 */
export class RestrictedReadSetupError extends Error {
  override name = 'RestrictedReadSetupError' as const;
  constructor(message: string) {
    super(message);
  }
}

/** Marker the setup script touches immediately before exec. Absent ⟺ the CLI never ran under the sandbox (setup or verification failed). */
export const SETUP_OK_MARKER = '.setup-ok';

/**
 * Final exit state of the sandboxed child, observed at classification
 * time (round-7 item P2): 'own' — the child ended by itself
 * (exitCode set); 'killed' — it was ended by a signal OUR terminate()
 * sent (signalCode set, terminate ran); 'external-signal' — it died by
 * a signal nobody in this run sent (signalCode set, terminate never
 * ran: self-kill, OOM killer, an external killer); 'unknown' — no exit
 * delivered yet. signalCode alone proves nothing about cause: our own
 * SIGTERM after an EPIPE can mask the child's imminent self-exit, and
 * an external signal during setup is a setup-side event, not proof of
 * a host transport fault.
 */
export type RestrictedReadExitState = 'own' | 'killed' | 'external-signal' | 'unknown';

/**
 * Pure end-of-run classification for runRestrictedRead (round-7 item
 * P2), unit-tested without a sandbox. The exit state MUST be the
 * final one, observed after the child has exited — NOT a snapshot
 * taken when the failure was recorded: Node delivers a stdin EPIPE
 * before the exit event (verified: /bin/false + 1 MiB stdin reports
 * EPIPE with exitCode and signalCode both null), so a stop-time
 * snapshot misreads a self-failed child as "still alive".
 * With the marker present the CLI ran, so any failure keeps its class;
 * without it:
 * - no failure → setup failure;
 * - AbortError, SecurityFailure, RestrictedReadSetupError → as-is;
 * - TimeoutError (the host timer's named error) → ordinary, retryable;
 * - any other failure with the child ended on its own → setup failure
 *   (the setup failure itself or its consequence, e.g. the EPIPE from
 *   its early exit);
 * - any other failure with the child killed by our terminate() →
 *   ordinary (it was alive when stop ran, so the failure is a host
 *   transport issue);
 * - any other failure with the child dead by an external signal, or
 *   with no exit delivered → setup failure (fail closed: setup never
 *   completed and no host cause is proven).
 */
export function classifyRestrictedReadEnd(failure: Error | undefined, markerPresent: boolean, exitState: RestrictedReadExitState): void {
  if (markerPresent) {
    if (failure) throw failure;
    return;
  }
  if (!failure) {
    throw new RestrictedReadSetupError('restricted-read setup did not complete: sandbox setup or snapshot verification failed before exec');
  }
  if (failure.name === 'AbortError') throw failure;
  if (failure instanceof SecurityFailure || failure instanceof RestrictedReadSetupError) throw failure;
  if (failure.name === 'TimeoutError') throw failure;
  if (exitState === 'killed') throw failure;
  throw new RestrictedReadSetupError(`restricted-read setup did not complete: ${failure.message}`);
}

/**
 * Pure failure-class preservation for stop()'s cleanup path (round-5
 * item P2): a cleanup failure must not demote the original failure's
 * class. Covers SecurityFailure, RestrictedReadSetupError, AbortError
 * and TimeoutError; anything else becomes an ordinary Error.
 */
export function withCleanupSuffix(prev: Error | undefined, suffix: string): Error {
  const message = `${prev?.message ?? 'restricted-read'}; ${suffix}`;
  if (prev instanceof SecurityFailure) return new SecurityFailure(message);
  if (prev instanceof RestrictedReadSetupError) return new RestrictedReadSetupError(message);
  if (prev?.name === 'AbortError') {
    const aborted = new Error(message);
    aborted.name = 'AbortError';
    return aborted;
  }
  if (prev?.name === 'TimeoutError') {
    const timedOut = new Error(message);
    timedOut.name = 'TimeoutError';
    return timedOut;
  }
  return new Error(message);
}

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
  /**
   * Manifest the published docs must still match at spawn time. The setup
   * script re-hashes the staged docs against it before exec and aborts
   * with exit 125 on any mismatch (same-call tamper, spec §3) — so the
   * snapshot is verified on the production path, not only in unit tests.
   */
  manifest?: import('./manifest.js').DocumentManifest;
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
 * docs submount travels with it. The fake /proc comes LAST (after the /tmp
 * rbind, staged at /tmp/fakeproc): empirically, proc-file binds staged
 * under tempDir break later binds onto tempDir/* (docs bind fails EPERM),
 * while dir binds do not — so no proc-file bind may exist under tempDir
 * before the docs bind. Paths come from the layout, never from $HOME
 * inside (spawn env sets HOME to the private temp dir).
 */
export function buildSandboxScript(layout: WrapperLayout, binary: string, args: string[], manifest?: import('./manifest.js').DocumentManifest): string {
  const staging = join(layout.tempDir, DOCS_STAGING_NAME);
  const fakeProc = '/tmp/fakeproc';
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
    // P1-5: the stage itself must be read-only too. The final /tmp rbind
    // below is NOT remounted RO, so a writable stage would stay a
    // writable alias for the host kept tree inside the namespace
    // (/tmp/.keep-i) — the target-side remount alone does not close it.
    // A recursive bind replicates submount RO flags (verified in a user
    // namespace: a write through the replicated path fails), so this
    // stage remount is sufficient; no post-rbind remount is needed.
    lines.push(`mount -o remount,ro,bind ${shellQuote(stage)}`);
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
  // Spawn-time snapshot verification (spec §3): re-hash the staged docs
  // against the publish manifest BEFORE the /tmp rbind and exec. A
  // mismatch aborts with 125 before the CLI ever runs, so a same-call
  // mutation of the staged docs cannot reach the model. New calls carry
  // their own manifest and never hit this path with a stale one.
  if (manifest) {
    for (const entry of manifest.entries) {
      const target = join(staging, entry.name);
      lines.push(`test -f ${shellQuote(target)} && test ! -L ${shellQuote(target)} || exit 125`);
      lines.push(`test "$(sha256sum ${shellQuote(target)} | cut -d' ' -f1)" = ${shellQuote(entry.sha256)} || exit 125`);
    }
  }
  lines.push(`mount --rbind ${shellQuote(layout.tempDir)} /tmp`);
  // Fake /proc, staged at /tmp/fakeproc (the rebound tempDir, writable)
  // AFTER the /tmp rbind, for the ordering reason above. Sources must
  // still resolve: /proc is untouched until the tmpfs cover below.
  // NOTE: bind /proc/$$/<file>, never /proc/self/<file>: a bind of the
  // self symlink resolves stale and reads back ESRCH ("No such process"),
  // while the explicit-pid bind reads live — and $$ is this shell's pid,
  // which the final exec preserves, so the CLI reads its own data.
  lines.push(`mkdir -p ${shellQuote(join(fakeProc, 'self'))} ${shellQuote(join(fakeProc, 'sys', 'vm'))}`);
  for (const name of ['statm', 'maps', 'cgroup', 'stat']) {
    lines.push(`touch ${shellQuote(join(fakeProc, 'self', name))}`);
    lines.push(`mount --bind /proc/$$/${name} ${shellQuote(join(fakeProc, 'self', name))}`);
  }
  for (const name of ['overcommit_memory', 'mmap_min_addr']) {
    lines.push(`touch ${shellQuote(join(fakeProc, 'sys', 'vm', name))}`);
    lines.push(`mount --bind /proc/sys/vm/${name} ${shellQuote(join(fakeProc, 'sys', 'vm', name))}`);
  }
  // Magic symlinks Bun/claude resolve at runtime: cwd (the CLI's working
  // directory check fails without it: "Can't access working directory")
  // and exe (its own binary path). Both are static here because the CLI
  // never chdirs away from /tmp/docs and its binary path is fixed.
  // -fn: the tempDir (and thus /tmp/fakeproc) persists across calls that
  // share a layout, so re-linking must replace an existing symlink (which
  // may point at a directory) rather than follow it into that directory.
  lines.push(`ln -sfn ${shellQuote(SANDBOX_DOCS_PATH)} ${shellQuote(join(fakeProc, 'self', 'cwd'))}`);
  lines.push(`ln -sfn ${shellQuote(binary)} ${shellQuote(join(fakeProc, 'self', 'exe'))}`);
  // The fd directory: Bun canonicalizes paths (including the working
  // directory) by opening them and readlinking /proc/self/fd/N — without
  // it every such lookup fails ENOENT and claude reports the directory
  // as nonexistent. A directory bind shows the CLI's own live fd table
  // (same pid after exec); it reveals nothing about host processes.
  lines.push(`mkdir -p ${shellQuote(join(fakeProc, 'self', 'fd'))}`);
  lines.push(`mount --bind /proc/$$/fd ${shellQuote(join(fakeProc, 'self', 'fd'))}`);
  lines.push('mount -t tmpfs tmpfs /proc');
  lines.push(`mount --rbind ${shellQuote(fakeProc)} /proc`);
  lines.push('mount -t tmpfs tmpfs /dev/shm');
  lines.push(`cd ${shellQuote(SANDBOX_DOCS_PATH)}`);
  // Setup-complete marker, touched LAST before exec: the host treats a
  // missing marker as a setup/verification failure (RestrictedReadSetupError),
  // never as the CLI's exit code. This kills the exit-125 collision: a
  // CLI that itself exits 125 after a successful setup is an ordinary
  // failure, because the marker is present. A CLI that deletes the marker
  // only fails itself closed (safe direction).
  lines.push(`touch ${shellQuote(`/tmp/${SETUP_OK_MARKER}`)}`);
  lines.push(`exec ${shellQuote(binary)} ${args.map(shellQuote).join(' ')}`.trimEnd());
  return lines.join('\n');
}

/** Full unshare argv: namespaces + kill-child + inner shell script (no pid ns: see header). */
export function buildUnshareArgs(unshareBin: string, layout: WrapperLayout, binary: string, args: string[], manifest?: import('./manifest.js').DocumentManifest): string[] {
  return [
    '--user', '--map-root-user', '--mount', '--kill-child',
    '/bin/sh', '-c', buildSandboxScript(layout, binary, args, manifest),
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
  // The tempDir may be reused across calls sharing a layout: a stale
  // setup-ok marker from an earlier call must not mask this call's
  // setup failure. Each call starts marker-free and touches its own.
  rmSync(join(options.layout.tempDir, SETUP_OK_MARKER), { force: true });
  const unshareBin = findUnshare();
  if (!unshareBin) throw new RestrictedReadSetupError('restricted-read wrapper requires `unshare` (util-linux), which is not available; refusing to run unsandboxed (failIfUnavailable)');
  // The sandbox binds tempDir over /tmp: a binary stored under /tmp would be
  // hidden from itself at exec time. Fail closed instead of running blind.
  if (options.binary === '/tmp' || options.binary.startsWith('/tmp/')) {
    throw new RestrictedReadSetupError('restricted-read binary must not live under /tmp (hidden by the sandbox bind); install it elsewhere');
  }
  // keepDirs guards (fail-closed): a kept tree that re-exposes a covered
  // tree, or that /tmp would hide, silently defeats the sandbox.
  for (const dir of options.layout.keepDirs ?? []) {
    if (!existsSync(dir)) throw new RestrictedReadSetupError(`restricted-read keepDir does not exist: ${dir}`);
    if (dir === '/tmp' || dir.startsWith('/tmp/')) {
      throw new RestrictedReadSetupError(`restricted-read keepDir must not live under /tmp (hidden by the sandbox bind): ${dir}`);
    }
    for (const covered of [options.layout.homeDir, ...options.layout.coverDirs]) {
      if (isAncestorOrEqual(dir, covered)) {
        throw new RestrictedReadSetupError(`restricted-read keepDir ${dir} must not contain covered tree ${covered}`);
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
      throw new RestrictedReadSetupError(`restricted-read binaryDir ${options.layout.binaryDir} must not contain covered tree ${covered} (a plain bind would shadow the cover)`);
    }
  }
  for (const kept of options.layout.keepDirs ?? []) {
    if (isStrictAncestor(options.layout.binaryDir, kept)) {
      throw new RestrictedReadSetupError(`restricted-read binaryDir ${options.layout.binaryDir} must not contain kept tree ${kept} (a plain bind would shadow the keep)`);
    }
  }
  if (isAncestorOrEqual(options.layout.binaryDir, options.layout.tempDir)) {
    throw new RestrictedReadSetupError(`restricted-read binaryDir ${options.layout.binaryDir} must not contain the temp dir ${options.layout.tempDir}`);
  }
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  const proxyEnvVar = options.proxyEnvVar ?? 'ANTHROPIC_BASE_URL';
  const child = spawn(unshareBin, buildUnshareArgs(unshareBin, options.layout, options.binary, options.args, options.manifest), {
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
    // Round-7 item P2: whether OUR terminate() ran is what lets the
    // end-of-run classification tell our SIGTERM/SIGKILL apart from an
    // external or self-sent signal. Set on entry: if the child had
    // already exited, terminate returns immediately, but then exitCode
    // is set and the 'own' branch takes precedence anyway.
    terminatedByUs = true;
    // Round-3 item 3: the grace wait must NOT depend on the run
    // signal — delay(20, undefined) reads currentSignal() from ALS,
    // which is already aborted when a security failure cancels the
    // run, so the wait threw AbortError immediately and SIGKILL never
    // ran. A plain setTimeout sleep is signal-free by construction.
    // Round-4 item P2: a signal-killed child has exitCode null and
    // signalCode set — checking exitCode alone misjudges a SIGKILLed
    // child as unreaped and waits out both graces for nothing.
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
    for (const [sig, grace] of [['SIGTERM', TERM_GRACE_MS], ['SIGKILL', KILL_GRACE_MS]] as const) {
      if (exited()) return;
      await killGroup(sig);
      const until = Date.now() + grace;
      while (!exited() && Date.now() < until) await sleep(20);
      if (exited()) return;
    }
    throw new Error('restricted-read child could not be reaped after SIGKILL');
  };
  let termination: Promise<void> | undefined;
  // Round-7 item P2: whether terminate() ran (see terminate above).
  let terminatedByUs = false;
  const stop = (reason: Error): Promise<void> => {
    failure ??= reason;
    // Preserve the failure class through cleanup: a cleanup failure must
    // not demote a security/setup failure, a pause (AbortError), or a
    // host timeout (TimeoutError) to an ordinary error. (Round-5 item
    // P2: the old fallthrough lost TimeoutError, upgrading an ordinary
    // timeout to a setup/security failure when the marker was absent.)
    termination ??= terminate().then(interrupt, (err) => {
      const prev = failure;
      const suffix = `cleanup failed: ${(err as Error).message}`;
      failure = withCleanupSuffix(prev, suffix);
      interrupt();
    });
    return termination;
  };
  const onAbort = () => { void stop(abortError(signal)).catch(() => {}); };
  // P2: stdout/stderr accumulate in host memory — a runaway sandboxed
  // CLI must not be able to grow them without bound. Breach kills the
  // child and surfaces as an error at the provider (never silent
  // truncation: a truncated reply would be misread as the model's
  // actual output). The breach is a host-integrity failure, so the
  // provider treats it as a security failure (run-fatal), not an
  // ordinary provider error.
  const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
  let outputBytes = 0;
  let errorBytes = 0;
  let outputCapped = false;
  const capCheck = (chunk: unknown, stream: 'stdout' | 'stderr'): string | null => {
    if (outputCapped) return null;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    if (stream === 'stdout') {
      outputBytes += buf.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        outputCapped = true;
        void stop(new SecurityFailure(`restricted-read stdout exceeded ${MAX_OUTPUT_BYTES} byte cap`)).catch(() => {});
        return null;
      }
    } else {
      errorBytes += buf.length;
      if (errorBytes > MAX_OUTPUT_BYTES) {
        outputCapped = true;
        void stop(new SecurityFailure(`restricted-read stderr exceeded ${MAX_OUTPUT_BYTES} byte cap`)).catch(() => {});
        return null;
      }
    }
    return buf.toString();
  };
  child.stdout.on('data', (chunk) => { const text = capCheck(chunk, 'stdout'); if (text !== null) output += text; });
  child.stderr.on('data', (chunk) => { const text = capCheck(chunk, 'stderr'); if (text !== null) error += text; });
  child.on('error', (err) => { failure ??= new RestrictedReadSetupError(`unshare not available: ${err.message}`); });
  child.on('close', (exitCode) => { code = exitCode; closed = true; close(); });
  // Round-7 item P2: an EPIPE must NOT trigger an immediate SIGTERM.
  // The child may have closed stdin and be about to exit on its own
  // (e.g. setup failing with 125 right after), and our SIGTERM would
  // rewrite its exit as signalCode, masking the setup failure. Wait up
  // to STDIN_EXIT_GRACE_MS for the child to exit on its own — raced
  // against pipes-close and termination, so an abort, a cap, a timer,
  // or an already-exited child ends the wait immediately. Only if the
  // child is still alive and no other failure won the race do we stop
  // it, and then it is genuinely a host transport issue. The wait is
  // failure-path-only (never on the success path).
  const STDIN_EXIT_GRACE_MS = 500;
  const stopAfterStdinGrace = (err: Error): void => {
    void Promise.race([
      new Promise<void>((r) => setTimeout(r, STDIN_EXIT_GRACE_MS)),
      closedPromise,
      interrupted,
    ]).then(() => {
      if (!closed && failure === undefined) void stop(err).catch(() => {});
    });
  };
  child.stdin.on('error', (err) => { stopAfterStdinGrace(new Error(`restricted-read stdin error: ${err.message}`)); });
  // The host timer's error carries a distinct name so the end-of-run
  // classification can tell a host-killed slow setup (ordinary,
  // retryable) from a setup failure or its consequent I/O errors
  // (round-4 item 2).
  const timer = timeoutMs > 0 ? setTimeout(() => {
    const timeoutErr = new Error(`restricted-read timed out after ${timeoutMs}ms`);
    timeoutErr.name = 'TimeoutError';
    void stop(timeoutErr).catch(() => {});
  }, timeoutMs) : undefined;
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    else {
      try {
        child.stdin.end(options.prompt);
      } catch (err) {
        stopAfterStdinGrace(new Error(`restricted-read failed to write prompt: ${(err as Error).message}`));
      }
    }
    await Promise.race([closedPromise, interrupted]);
    if (termination) await termination.catch(() => {});
    if (!closed) {
      // Round-6 item P2: the old pipes-close timeout rejected with the
      // raw failure, bypassing the end-of-run classification entirely
      // (a setup failure recorded as an ordinary EPIPE would have
      // stayed ordinary). The wait is bounded; classification below
      // always runs, with the exit state observed afterwards.
      await Promise.race([
        closedPromise,
        new Promise<void>((r) => setTimeout(r, KILL_GRACE_MS)),
      ]);
    }
    // End-of-run classification (round-7 item P2, pure helper
    // classifyRestrictedReadEnd above): wait for the exit event first
    // (bounded — 'close' already implies it, but the pipes-timeout
    // path may classify while exit is still undelivered), then judge
    // by the FINAL exit state plus whether our terminate() ran: a
    // child that ended on its own, died by an external signal, or
    // never delivered an exit, all fail closed without a marker; only
    // a child our terminate() killed counts as a host transport issue.
    await Promise.race([
      new Promise<void>((r) => {
        if (child.exitCode !== null || child.signalCode !== null) r();
        else child.once('exit', () => r());
      }),
      new Promise<void>((r) => setTimeout(r, 1000)),
    ]);
    const exitState: RestrictedReadExitState =
      child.exitCode !== null ? 'own'
      : child.signalCode !== null ? (terminatedByUs ? 'killed' : 'external-signal')
      : 'unknown';
    classifyRestrictedReadEnd(failure, existsSync(join(options.layout.tempDir, SETUP_OK_MARKER)), exitState);
    // Classification runs first (a setup/security failure must not be
    // masked by the pipes timeout); a run whose pipes never closed
    // still fails, with the old timeout message.
    if (!closed) throw new Error('restricted-read; process pipes did not close after termination');
    return { code, output, error };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.unref();
  }
}
