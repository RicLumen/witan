/** Managed CLI processes. Empty cwd is hygiene, not a zero-tool boundary. */
import { type ChildProcess } from 'node:child_process';
import type { AIProvider, ChatMessage, ProviderStatus, ProviderCallOptions } from '../types.js';
export interface CliProviderOptions {
    name: string;
    binary: string;
    binEnvVar?: string;
    model?: string;
    /** Explicit directories remain caller-owned. */
    cwd?: string;
    /** Defaults to 10 minutes; 0 disables the request deadline. */
    timeoutMs?: number;
}
export declare function killAllCliChildren(): Promise<void>;
export declare function liveCliChildCount(): number;
export declare abstract class CliProviderBase implements AIProvider {
    readonly name: string;
    abstract readonly transport: string;
    readonly model: string;
    readonly toolPolicy: 'sandboxed' | 'unknown';
    protected readonly binary: string;
    protected readonly cwd: string;
    protected readonly timeoutMs: number;
    private readonly ownsCwd;
    private disposed;
    private disposal?;
    private cleanupFailure?;
    private readonly processes;
    constructor(opts: CliProviderOptions);
    protected abstract buildArgs(): string[];
    protected abstract parseOutput(output: string): string;
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    protected buildPrompt(messages: ChatMessage[], systemPrompt?: string): string;
    protected runCli(prompt: string, signal?: AbortSignal | undefined): Promise<string>;
    private runProcess;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
    dispose(): Promise<void>;
}
export type { ChildProcess };
