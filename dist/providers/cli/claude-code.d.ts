import { CliProviderBase, type CliProviderOptions } from './base.js';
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
    constructor(opts: CliProviderOptions & {
        restrictedRead?: ClaudeCodeRestrictedReadConfig;
    });
    /** Whether this provider runs every call sandboxed (restricted-read configured). */
    get restrictedRead(): boolean;
    protected buildArgs(): string[];
    /** Restricted-read argv: only Read visible, plus a settings overlay blocking reads outside the working directory. */
    protected buildRestrictedArgs(): string[];
    protected parseOutput(output: string): string;
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    private chatRestrictedRead;
}
