/**
 * Core provider abstraction.
 *
 * A provider is model-agnostic transport + auth. Roles (deliberator, decider,
 * executor, verifier) are assigned to *participants* in config, never hardcoded
 * to a provider. See config/types.ts.
 */
export interface ChatMessage {
    role: 'user' | 'assistant' | 'system';
    content: string;
}
/** Availability state of a provider. Never assume a provider is usable. */
export interface ProviderStatus {
    available: boolean;
    /** Machine-readable reason when unavailable: 'no_auth' | 'quota_exhausted' | 'not_installed' | 'plan_ineligible' | 'error' */
    reason?: string;
    /** Human-readable detail. */
    detail?: string;
}
export interface AIProvider {
    /** Participant-facing name, e.g. 'gpt-main'. */
    readonly name: string;
    /** Underlying transport, e.g. 'codex-cli' | 'gemini-api' | 'openai-compatible'. */
    readonly transport: string;
    /** Model identifier as the transport expects it. */
    readonly model: string;
    chat(messages: ChatMessage[], systemPrompt?: string): Promise<string>;
    /** Lightweight check. Must not consume meaningful quota. */
    checkAvailability(): Promise<ProviderStatus>;
}
/** Quota hints for scheduling (free tiers are thin). */
export interface QuotaHints {
    /** Requests per minute, if known. */
    rpm?: number;
    /** Requests per day, if known. */
    rpd?: number;
}
