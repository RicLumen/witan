/**
 * Model capabilities catalog.
 *
 * Witan-maintained static metadata, shipped with the package. The catalog
 * ANNOTATES discovery results; it is not a whitelist — models discovered
 * live but absent here are listed normally, with capabilities "unknown".
 *
 * "Unknown" and "unsupported" are different states and must never be
 * conflated: unknown means we have no verified data for that
 * model/transport combination; unsupported means a verified empty option
 * list.
 *
 * reasoning_effort values are the model's NATIVE option values (e.g.
 * GPT's low/medium/high/xhigh/max/ultra). Witan stores and passes them
 * through unchanged — no normalized scale, no mapping table.
 */

export interface CatalogEntry {
  /** Native reasoning-effort option values. Empty array = verified unsupported. Undefined (no entry) = unknown. */
  reasoningEffortOptions: string[];
  /** The model's own default when the parameter is omitted, if verified. */
  defaultEffort?: string;
  note?: string;
}

const CATALOG: Record<string, CatalogEntry> = {
  // Codex CLI (ChatGPT subscription). Options per the CLI's model
  // configuration as observed 2026-10; CLI transports have no live model
  // enumeration, so the catalog is also their discovery source.
  'codex-cli:gpt-6.1-sol': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login',
  },
  'codex-cli:gpt-6-sol': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login',
  },
  'codex-cli:gpt-6-luna': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login',
  },
  'codex-cli:gpt-6-astra': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login; consumes quota very fast',
  },
  // OpenAI API models reachable through the openai-compatible transport.
  'openai-compatible:gpt-6.1-sol': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  },
  // Gemini API: three thinking tiers exposed by the API surface witan uses.
  'gemini-api:gemini-3.8-flash': {
    reasoningEffortOptions: ['low', 'medium', 'high'],
    note: 'free-tier eligible on AI Studio keys (account-dependent)',
  },
  'gemini-api:gemini-3.8-pro': {
    reasoningEffortOptions: ['low', 'medium', 'high'],
    note: 'no free quota on AI Studio free tier',
  },
  // Same native thinkingLevel values on the official stream transport.
  'gemini-generate:gemini-3.8-flash': {
    reasoningEffortOptions: ['low', 'medium', 'high'],
    note: 'official Gemini API streamGenerateContent; billed as API usage',
  },
  'gemini-generate:gemini-3.8-pro': {
    reasoningEffortOptions: ['low', 'medium', 'high'],
    note: 'official Gemini API streamGenerateContent; billed as API usage',
  },
  // Claude Code CLI: the CLI exposes no per-model native effort tiers to
  // witan, so through this transport no reasoning_effort options are
  // selectable (verified-unsupported via this transport, not a claim
  // about the models themselves).
  'claude-code:claude-sonnet-5': {
    reasoningEffortOptions: [],
    note: 'via Claude Code CLI subscription login; no effort tiers exposed by the CLI',
  },
  // Mock transport: deterministic test double.
  'mock:mock': { reasoningEffortOptions: [] },
};

/** Look up catalog metadata. Undefined = unknown (NOT unsupported). */
export function lookupCatalog(transport: string, model: string): CatalogEntry | undefined {
  return CATALOG[`${transport}:${model}`];
}

/** All model ids the catalog knows for a transport (catalog-only discovery). */
export function catalogModelsForTransport(transport: string): string[] {
  return Object.keys(CATALOG)
    .filter((k) => k.startsWith(`${transport}:`))
    .map((k) => k.slice(transport.length + 1));
}

export type EffortResolution =
  | { state: 'unset' }
  | { state: 'ok'; requested: string; effective: string }
  | { state: 'unverified'; requested: string; effective: string; warning: string }
  | { state: 'invalid'; requested: string; effective?: string; warning: string };

/**
 * Resolve a participant's configured reasoning_effort against the catalog.
 * Invalid values are never passed through silently: the effective setting
 * falls back to omitting the parameter (provider default).
 */
/**
 * One participant's reasoning_effort diagnostic record (runtime spec §2).
 * Frozen at run preparation from the ORIGINAL configured value and the
 * FINAL constructed model. `effective` means only "the value witan
 * resolved for building requests" (null = parameter omitted) — never a
 * claim that a server applied it.
 */
export interface EffortDiagnostic {
  readonly participant: string;
  readonly transport: string;
  /** Final constructed model; null when the transport defaults externally or no model is set. */
  readonly model: string | null;
  /** Value in the user's original configuration (before any load-time stripping); null when never configured. */
  readonly requested: string | null;
  /** Resolved value used to build requests; null = parameter omitted. */
  readonly effective: string | null;
  readonly state: 'unset' | 'ok' | 'unverified' | 'invalid';
}

/** Merge rule (spec §2): resolve the ORIGINAL request against the FINAL model. */
export function diagnoseReasoningEffort(
  participant: string,
  transport: string,
  model: string | null,
  requested: string | undefined,
): EffortDiagnostic {
  const r = resolveReasoningEffort(transport, model ?? undefined, requested);
  // Frozen at creation: a snapshot that callers could mutate would let
  // the reported record drift from the value actually bound into the
  // provider's requests.
  switch (r.state) {
    case 'unset':
      return Object.freeze({ participant, transport, model, requested: null, effective: null, state: 'unset' });
    case 'ok':
    case 'unverified':
      return Object.freeze({ participant, transport, model, requested: r.requested, effective: r.effective, state: r.state });
    case 'invalid':
      return Object.freeze({ participant, transport, model, requested: r.requested, effective: null, state: 'invalid' });
  }
}

/**
 * One-line rendering of a diagnostic for run-start summaries and report
 * configuration sections (runtime spec §5), e.g. `alice: xhigh → xhigh
 * [ok]`, `bob: ultra → omitted [invalid]`. A null requested renders as
 * `unset`; a null effective renders as `omitted` (parameter not sent).
 */
export function formatEffortDiagnostic(d: EffortDiagnostic): string {
  return `${d.participant}: ${d.requested ?? 'unset'} → ${d.effective ?? 'omitted'} [${d.state}]`;
}

export function resolveReasoningEffort(transport: string, model: string | undefined, requested?: string): EffortResolution {
  if (requested === undefined) return { state: 'unset' };
  const entry = model ? lookupCatalog(transport, model) : undefined;
  if (!entry) {
    return {
      state: 'unverified',
      requested,
      effective: requested,
      warning: `reasoning_effort "${requested}" cannot be verified for ${transport}/${model ?? '(default model)'} (not in catalog); kept as configured`,
    };
  }
  if (entry.reasoningEffortOptions.length === 0) {
    return {
      state: 'invalid',
      requested,
      warning: `reasoning_effort "${requested}" set but ${transport}/${model} does not support reasoning effort; the parameter will be omitted (provider default applies)`,
    };
  }
  if (!entry.reasoningEffortOptions.includes(requested)) {
    return {
      state: 'invalid',
      requested,
      warning: `reasoning_effort "${requested}" is not a native option for ${transport}/${model} (options: ${entry.reasoningEffortOptions.join(', ')}); the parameter will be omitted (provider default applies)`,
    };
  }
  return { state: 'ok', requested, effective: requested };
}
