import { CliProviderBase, type CliProviderOptions } from './base.js';
import { type CallSnapshot, type DocumentManifest } from '../../admission/manifest.js';
import type { ChatMessage, ProviderCallOptions } from '../types.js';
export interface ClaudeCodeRestrictedReadConfig {
    /** Host-side proxy URL (no credentials in the sandbox). */
    proxyUrl: string;
    proxyEnvVar?: string;
    /** Real host $HOME (covered). Defaults to process.env.HOME; missing fails closed. */
    homeDir?: string;
    /** Additional host trees to cover (repo, state dir). */
    coverDirs?: string[];
    /**
     * Host trees re-bound read-only after covering: CLI install subtrees
     * that live under a covered tree (e.g. ~/.npm-global when the binary is
     * a shim execing into it). Must not contain any covered tree.
     */
    keepDirs?: string[];
}
export declare class ClaudeCodeProvider extends CliProviderBase {
    readonly transport = "claude-code";
    private readonly restrictedReadConfig?;
    private callCounter;
    /**
     * Last issued call snapshot (set at publish time, BEFORE spawn, so the
     * engine can capture it for in-flight calls too). The engine attaches
     * it to the call's pending record; on resume, the supplier's docs must
     * verify against this frozen manifest (spec §6), else resume refuses.
     */
    lastCallSnapshot?: {
        snapshot: CallSnapshot;
        manifest: DocumentManifest;
    };
    constructor(opts: CliProviderOptions & {
        restrictedRead?: ClaudeCodeRestrictedReadConfig;
    });
    /** Whether this provider runs every call sandboxed (restricted-read configured). */
    get restrictedRead(): boolean;
    /**
     * Evidence binding for admission: the exact implementation + config this
     * instance will launch with. Undefined when not restricted-read
     * configured (direct mode can never be admitted), or when the binary
     * cannot be resolved or read (fail-closed: no binding, no admission).
     *
     * The binding is memoized at first call (admission time): configHash
     * covers the config AND the binary's content hash plus its stat tuple
     * (dev/ino/size/mtime/mode). A pause-period binary replacement therefore
     * invalidates old evidence (a fresh instance computes a different
     * binding), and the per-call drift check in chatRestrictedRead compares
     * the live stat tuple against the memoized admission tuple. The content
     * hash is read in 1 MiB chunks (the real claude binary is ~300 MB; a
     * single read would spike memory) and only once per instance; the
     * per-call check is a stat call, not a re-hash. Residual: an in-run,
     * in-place overwrite that also forges the stat tuple is not detected
     * by the per-call check (the next admission's content hash would still
     * catch old-evidence replay).
     */
    private boundBinary;
    /**
     * Memoize the admitted binary. undefined = restricted-read is not
     * configured (the field stays unset so a later config can still bind).
     * null = configured, but the binary cannot be resolved or read.
     */
    private ensureBoundBinary;
    restrictedReadBinding(): {
        implementation: string;
        configHash: string;
    } | undefined;
    protected buildArgs(): string[];
    /** Restricted-read argv: only Read visible, plus a settings overlay blocking reads outside the working directory. */
    protected buildRestrictedArgs(): string[];
    protected parseOutput(output: string): string;
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    private chatRestrictedRead;
}
