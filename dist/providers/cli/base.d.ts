import type { AIProvider, ChatMessage, ProviderStatus } from '../types.js';
export interface CliProviderOptions {
    name: string;
    /** Binary name, e.g. 'codex'. */
    binary: string;
    /** Env var holding a binary override, e.g. 'CODEX_BIN'. */
    binEnvVar?: string;
    model?: string;
    cwd?: string;
    timeoutMs?: number;
}
export declare abstract class CliProviderBase implements AIProvider {
    readonly name: string;
    abstract readonly transport: string;
    readonly model: string;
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
