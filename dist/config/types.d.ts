/**
 * Witan configuration.
 *
 * Design rule: roles are assignments, not architecture. Any participant
 * (provider + model) can fill any role. The default below reflects one
 * user's subscriptions; it is not a product constraint.
 */
export interface ParticipantConfig {
    /** Transport: 'codex-cli' | 'claude-code' | 'gemini-cli' | 'openai-compatible' | 'anthropic-api' | 'gemini-api' | 'mock' */
    transport: string;
    /** Model id as the transport expects. Omit for CLI transports that pick their own default. */
    model?: string;
    /** Base URL override (relays, custom endpoints). Protocol-neutral: any OpenAI-compatible endpoint works. */
    base_url?: string;
    /** API key (supports ${ENV_VAR} substitution). Omit for subscription transports. */
    api_key?: string;
    /** Quota hints for scheduling, e.g. free tiers. */
    quota?: {
        rpm?: number;
        rpd?: number;
    };
    /** System prompt for this participant (anti-sycophancy etc.). */
    system_prompt?: string;
}
export interface RolesConfig {
    /** Participants who deliberate (blind round 1, then cross-examination). */
    deliberators: string[];
    /** Participant who freezes the question spec and the final plan. */
    decider: string;
    /** Participant who writes the neutral summary. */
    summarizer: string;
    /** Participant who verifies the summary against the debate. */
    verifier: string;
}
export interface WitanConfig {
    version: number;
    participants: Record<string, ParticipantConfig>;
    roles: RolesConfig;
    deliberation?: {
        max_rounds?: number;
        /** Stop early when convergence is detected. */
        converge_early?: boolean;
    };
}
export declare const DEFAULT_CONFIG: WitanConfig;
