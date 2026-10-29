/** Managed CLI processes. Empty cwd is hygiene, not a restricted-read boundary. */
import { type ChildProcess } from 'node:child_process';
import type { AIProvider, ChatMessage, ProviderStatus, ProviderCallOptions, ProviderReply } from '../types.js';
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
interface ManagedProcess {
    stop: (reason: Error) => Promise<void>;
    finished: Promise<unknown>;
}
/** Register a child `killAllCliChildren` must reap. Returns an unregister function. */
export declare function trackLiveChild(child: ManagedProcess): () => void;
export declare function killAllCliChildren(): Promise<void>;
export declare function liveCliChildCount(): number;
export declare abstract class CliProviderBase implements AIProvider {
    readonly name: string;
    abstract readonly transport: string;
    readonly model: string;
    readonly toolPolicy: 'sandboxed' | 'unknown';
    protected readonly binary: string;
    protected readonly effectiveReasoningEffort?: string;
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
    /**
     * CLI receipts are always unknown-basis: CLI stdout carries no
     * reliable model or usage fields, so nothing is fabricated. One
     * attempt only — this delegates to chat(), never runs the CLI twice.
     */
    chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply>;
    protected buildPrompt(messages: ChatMessage[], systemPrompt?: string): string;
    protected runCli(prompt: string, signal?: AbortSignal | undefined): Promise<string>;
    private runProcess;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
    dispose(): Promise<void>;
}
export type { ChildProcess };
