/**
 * Completion stop reasons for API transports.
 *
 * OpenAI chat completions report `finish_reason`; Gemini reports
 * `finishReason`, and a prompt-level `blockReason` when there is no
 * candidate. A token-limit or content-filter stop is not a complete
 * answer. Throwing reuses the existing per-attempt failure path
 * (v1 records `ok: false`; v2 counts the call absent) instead of
 * adding a protocol status. The partial text is not returned.
 *
 * A missing reason is not a failure. Compatible endpoints often omit
 * the field; treating omission as truncation would reject complete
 * replies.
 *
 * `anthropic-api` is not implemented, so nothing reads `stop_reason`.
 * CLI stdout does not carry an equivalent field: codex JSONL exposes
 * the agent message text, and claude `--print` is plain text.
 */
export type IncompleteGenerationKind = 'token_limit' | 'content_filter';
export declare class IncompleteGenerationError extends Error {
    readonly kind: IncompleteGenerationKind;
    /** Upstream value, unchanged apart from being the string that was reported. */
    readonly stopReason: string;
    constructor(transport: string, kind: IncompleteGenerationKind, stopReason: string);
}
/** Throws when the reported stop means the answer is not complete. */
export declare function assertCompleteGeneration(transport: string, stopReason: string | null | undefined): void;
