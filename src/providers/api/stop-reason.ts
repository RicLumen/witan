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

const TOKEN_LIMIT = new Set(['length', 'max_tokens']);

/** Upstream names for "the filter stopped or withheld the answer". */
const CONTENT_FILTER = new Set([
  'content_filter',
  'safety',
  'recitation',
  'language',
  'blocklist',
  'prohibited_content',
  'spii',
  'image_safety',
]);

export type IncompleteGenerationKind = 'token_limit' | 'content_filter';

export class IncompleteGenerationError extends Error {
  readonly kind: IncompleteGenerationKind;
  /** Upstream value, unchanged apart from being the string that was reported. */
  readonly stopReason: string;

  constructor(transport: string, kind: IncompleteGenerationKind, stopReason: string) {
    super(`${transport} response incomplete: ${kind} (${stopReason})`);
    this.name = 'IncompleteGenerationError';
    this.kind = kind;
    this.stopReason = stopReason;
  }
}

/** Throws when the reported stop means the answer is not complete. */
export function assertCompleteGeneration(transport: string, stopReason: string | null | undefined): void {
  if (typeof stopReason !== 'string') return;
  const key = stopReason.trim().toLowerCase();
  if (!key) return;
  if (TOKEN_LIMIT.has(key)) throw new IncompleteGenerationError(transport, 'token_limit', stopReason);
  if (CONTENT_FILTER.has(key)) throw new IncompleteGenerationError(transport, 'content_filter', stopReason);
}
