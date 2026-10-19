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
    /** Machine-readable reason, including no_auth, quota_exhausted, not_installed, tool_policy, error. */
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
    /**
     * 工具能力声明（v2 zero-tool 准入用，§2 P5）：
     * - 'disabled'：可验证的无工具（实现上从不传递 tools 参数，如纯 chat API）；
     * - 'sandboxed'：沙箱/隔离缓解，但模型仍可能调用工具；
     * - 'unknown'：未声明。缺省为 'unknown'，v2 准入只接受 'disabled'。
     */
    readonly toolPolicy?: 'disabled' | 'sandboxed' | 'unknown';
    /** One actual generation attempt; retries belong to the quota scheduler. */
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    /** Lightweight check. Must not consume meaningful quota. */
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
    /** Release resources owned by this instance after its processes have exited. */
    dispose?(): void | Promise<void>;
}
export interface ProviderCallOptions {
    signal?: AbortSignal;
}
/** Quota hints for scheduling (free tiers are thin). */
export interface QuotaHints {
    /** Requests per minute, if known. */
    rpm?: number;
    /** Requests per day, if known. */
    rpd?: number;
}
