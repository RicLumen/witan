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
     * cannot be resolved (fail-closed: no binding, no admission).
     */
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
