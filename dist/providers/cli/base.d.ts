/**
 * Shared base for subscription-based CLI providers (codex, claude-code, ...).
 *
 * Deliberation boundary (R01): these providers are used for *thinking*, never
 * for acting. Two structural guards, not just prompts:
 *  1. Each deliberation runs in an isolated empty working directory, so even
 *     if the model reaches for tools there is nothing valuable to touch.
 *  2. No permission-bypass flags are ever passed. Codex uses read-only sandbox.
 */
import { type ChildProcess } from 'node:child_process';
import type { AIProvider, ChatMessage, ProviderStatus } from '../types.js';
export interface CliProviderOptions {
    name: string;
    /** Binary name, e.g. 'codex'. */
    binary: string;
    /** Env var holding a binary override, e.g. 'CODEX_BIN'. */
    binEnvVar?: string;
    model?: string;
    /**
     * Working directory. Defaults to a fresh empty temp dir per provider
     * instance (deliberation isolation). Pass an explicit dir only for the
     * executor role, never for deliberators.
     */
    cwd?: string;
    /** Request deadline. Defaults to 10 minutes; 0 disables (not recommended). */
    timeoutMs?: number;
}
export declare function killAllCliChildren(): void;
export declare function liveCliChildCount(): number;
export declare abstract class CliProviderBase implements AIProvider {
    readonly name: string;
    abstract readonly transport: string;
    readonly model: string;
    /**
     * CLI transports run the vendor CLI as a subprocess: the model keeps its
     * native tool capability inside the CLI's sandbox. Read-only sandbox +
     * isolated cwd mitigate, but do NOT verifiably disable tools —
     * v2 zero-tool admission (§2 P5) therefore rejects CLI transports.
     */
    readonly toolPolicy: "sandboxed";
    protected readonly binary: string;
    protected readonly cwd: string;
    protected readonly timeoutMs: number;
    constructor(opts: CliProviderOptions);
    /** Subclass builds the CLI args for a prompt read from stdin. */
    protected abstract buildArgs(): string[];
    /** Subclass extracts the assistant text from raw CLI output. */
    protected abstract parseOutput(output: string): string;
    chat(messages: ChatMessage[], systemPrompt?: string): Promise<string>;
    protected buildPrompt(messages: ChatMessage[], systemPrompt?: string): string;
    protected runCli(prompt: string): Promise<string>;
    checkAvailability(): Promise<ProviderStatus>;
}
/** Type-only re-export for subclasses that need it. */
export type { ChildProcess };
