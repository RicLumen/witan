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
    /** Machine-readable reason, including no_auth, quota_exhausted, not_installed, no_effort_channel, evidence, error. */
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
     * 工具能力声明（受限读证据准入用，spec §8）：
     * - 'disabled'：可验证的无工具（实现上从不传递 tools 参数，如纯 chat API），
     *   准入时按构造通过；
     * - 'sandboxed'：沙箱/隔离缓解，但模型仍可能调用工具，须持验证证据方可准入；
     * - 'unknown'：未声明。缺省为 'unknown'，CLI 通道无证据时拒绝准入。
     */
    readonly toolPolicy?: 'disabled' | 'sandboxed' | 'unknown';
    /** One actual generation attempt; retries belong to the quota scheduler. */
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    /** Lightweight check. Must not consume meaningful quota. */
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
    /** Release resources owned by this instance after its processes have exited. */
    dispose?(): void | Promise<void>;
    /**
     * Restricted-read evidence binding (spec §8, P1-1): the exact
     * implementation identity + config hash this provider instance will
     * actually launch with, or undefined when the provider is not
     * configured for restricted read (direct mode, or a transport with no
     * restricted-read mode at all, e.g. codex-cli). Admission requires
     * evidence matching this binding exactly; a provider without a binding
     * can never be admitted, no matter what evidence is presented.
     */
    restrictedReadBinding?(): {
        implementation: string;
        configHash: string;
    } | undefined;
}
export interface ProviderCallOptions {
    signal?: AbortSignal;
    /**
     * Per-call restricted-read docs (spec §5). When present AND the provider
     * is configured for restricted read, the call runs sandboxed with exactly
     * these docs readable; otherwise ignored (direct mode).
     */
    restrictedRead?: {
        docs: {
            name: string;
            content: string;
        }[];
        phase?: string;
    };
    /**
     * Called by restricted-read providers at publish time (before spawn)
     * with the call's snapshot + manifest, so the engine can freeze the
     * call's docs into the pending record for resume verification
     * (spec §6). Ignored by direct providers.
     */
    onCallSnapshot?: (snap: {
        snapshot: import('../admission/manifest.js').CallSnapshot;
        manifest: import('../admission/manifest.js').DocumentManifest;
    }) => void;
}
/** Quota hints for scheduling (free tiers are thin). */
export interface QuotaHints {
    /** Requests per minute, if known. */
    rpm?: number;
    /** Requests per day, if known. */
    rpd?: number;
}
