/**
 * Isolation-establishment failure: the sandbox could not be set up, or
 * the spawn-time snapshot verification failed, so the CLI never ran
 * under the intended restrictions. The provider converts this to a
 * SecurityFailure (run-fatal). Distinct from ordinary run failures
 * (timeouts, I/O errors, the CLI's own non-zero exit), which degrade
 * instead of killing the run.
 */
export declare class RestrictedReadSetupError extends Error {
    name: "RestrictedReadSetupError";
    constructor(message: string);
}
/** Marker the setup script touches immediately before exec. Absent ⟺ the CLI never ran under the sandbox (setup or verification failed). */
export declare const SETUP_OK_MARKER = ".setup-ok";
/**
 * Pure end-of-run classification for runRestrictedRead (round-8 items
 * P2-1/P2-2), unit-tested without a sandbox. Earlier rounds tried to
 * infer the cause from exit state, grace expiry, and whether our
 * terminate() ran — all three are refuted: Node delivers EPIPE before
 * the exit event; any grace duration is arbitrary (a child slower
 * than the grace still gets masked); and terminate() entry does not
 * prove our signal caused the death (an external signal plus a
 * stdio-holding grandchild reaches terminate with the mark set but
 * no signal sent). The failure's own errno is the source evidence:
 * with the marker present the CLI ran, so any failure keeps its class;
 * without it:
 * - no failure → setup failure;
 * - AbortError, SecurityFailure, RestrictedReadSetupError → as-is;
 * - TimeoutError (the host timer's named error) → ordinary, retryable;
 * - stdin EPIPE → setup failure (the read end vanished, so the child
 *   went away before setup completed);
 * - any other failure → ordinary (a host transport fault).
 */
export declare function classifyRestrictedReadEnd(failure: Error | undefined, markerPresent: boolean): void;
/**
 * Pure failure-class preservation for stop()'s cleanup path (round-5
 * item P2): a cleanup failure must not demote the original failure's
 * class. Covers SecurityFailure, RestrictedReadSetupError, AbortError
 * and TimeoutError; anything else becomes an ordinary Error.
 */
/**
 * SecurityFailure outranks an abort that arrived first. Same priority
 * as retry: a host-integrity failure must not be recorded as a pause.
 * Any other reason keeps the first one.
 */
export declare function preferStopReason(current: Error | undefined, next: Error): Error;
export declare function withCleanupSuffix(prev: Error | undefined, suffix: string): Error;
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
    /** Env var carrying the proxy URL. The wrapper has no provider default. */
    proxyEnvVar: string;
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
export declare const SANDBOX_DOCS_PATH = "/tmp/docs";
/** Single-quote a shell word (' -> '\''), the only escaping layer (argv is an array, no shell outside). */
export declare function shellQuote(word: string): string;
/** Resolve a binary to an absolute host path (PATH search for bare names); null when not found (fail-closed). */
export declare function resolveBinaryPath(binary: string): string | null;
/** Resolve `unshare` via PATH; null when the backend is absent (fail-closed). */
export declare function findUnshare(): string | null;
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
export declare function buildSandboxScript(layout: WrapperLayout, binary: string, args: string[], manifest?: import('./manifest.js').DocumentManifest): string;
/**
 * unshare argv after the binary. The binary itself is the spawn command
 * (`spawn(unshareBin, buildUnshareArgs(...))`), not an element of this list.
 * No pid namespace: see the file header.
 */
export declare function buildUnshareArgs(layout: WrapperLayout, binary: string, args: string[], manifest?: import('./manifest.js').DocumentManifest): string[];
/** Bumped when the sandbox script or env contract changes. Part of the recipe hash, so old evidence stops matching. */
export declare const RESTRICTED_READ_WRAPPER_VERSION = 1;
/** Scrubbed spawn env: minimal PATH, private HOME, proxy URL, nothing else (no credentials). */
export declare function buildSandboxEnv(layout: WrapperLayout, proxyEnvVar: string, proxyUrl: string, extraEnv?: Record<string, string>): Record<string, string>;
export declare function runRestrictedRead(options: RestrictedReadCallOptions): Promise<RestrictedReadResult>;
