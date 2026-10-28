/**
 * Witan configuration.
 *
 * Design rule: roles are assignments, not architecture. Any participant
 * (provider + model) can fill any role. The default below reflects one
 * user's subscriptions; it is not a product constraint.
 */

import type { ConsensusV2Config } from '../consensus/types.js';
import type { ReceiptSource } from '../providers/types.js';

/** How a participant's usage is billed (S0 §Quota). */
export type QuotaBillingType = 'api' | 'subscription';
/** Verification state of a declared subscription pool identity. */
export type QuotaPoolState = 'declared' | 'verified' | 'unknown';
/** Where an observed remaining allowance came from. */
export type QuotaObservationSource = 'manual' | 'gateway' | 'upstream' | 'unknown';
/**
 * Per-participant quota declaration (S0 §Quota, S4).
 * rpm/rpd are scheduling hints (unchanged). The subscription fields describe
 * the pool the participant draws from; participants sharing a quota_group
 * share one pool, so the pool-descriptive fields must agree across them
 * (enforced by the loader). `remaining` is an observation snapshot, not a
 * budget: absent remaining means unknown, never unlimited, and it never
 * gates admission (TokenBudget stays the run constraint).
 */
export interface SubscriptionQuota {
  rpm?: number;
  rpd?: number;
  billing_type?: QuotaBillingType;
  pool_state?: QuotaPoolState;
  /** Pool window label, e.g. '5h' or 'weekly'. */
  window?: string;
  /** Next reset instant (ISO 8601). */
  reset_at?: string;
  /** Observed remaining allowance, in pool units (0 is meaningful). Absent = unknown. */
  remaining?: number;
  /** Unit label for `remaining`, e.g. 'requests' or 'tokens'. */
  remaining_unit?: string;
  remaining_source?: QuotaObservationSource;
  /** When `remaining` was observed (ISO 8601). Absent = time unknown. */
  remaining_observed_at?: string;
  /** Max concurrent calls against the pool. */
  max_concurrency?: number;
}

/** Subscription-pool state learned per ledger key (S4): quota minus scheduling hints. */
export type PoolObservation = Omit<SubscriptionQuota, 'rpm' | 'rpd'>;

export interface ParticipantConfig {
  /** Transport: 'codex-cli' | 'claude-code' | 'gemini-cli' | 'openai-compatible' | 'anthropic-api' | 'gemini-api' | 'mock' */
  transport: string;
  /** Model id as the transport expects. Omit for CLI transports that pick their own default. */
  model?: string;
  /** Base URL override (relays, custom endpoints). Protocol-neutral: any OpenAI-compatible endpoint works. */
  base_url?: string;
  /** API key (supports ${ENV_VAR} substitution). Omit for subscription transports. */
  api_key?: string;
  /** Gateway transport only: name of a connection in config.connections. */
  connection?: string;
  /**
   * Explicit receipt source declaration. On the transports that read this
   * field (currently openai-compatible and gateway only; other transports
   * ignore it), an explicit value wins over provider inference
   * (openai-compatible: custom baseURL → 'unknown', default endpoint →
   * 'direct'). Use 'gateway' for entries whose traffic is routed through
   * a gateway — e.g. a magpie endpoint — where the transport alone does
   * not prove gateway routing. The gateway transport defaults to 'gateway'
   * without any declaration. Note the preset mechanism deliberately does
   * not stamp this: preset origin is not persisted, so a
   * magpie-instantiated entry needs this field set by hand for gateway
   * ledger attribution.
   */
  receipt_source?: ReceiptSource;
  /** Quota hints for scheduling, e.g. free tiers. */
  quota?: SubscriptionQuota;
  /** Shared account quota ledger key. Give aliases of one account the same group. */
  quota_group?: string;
  /** User-declared: this source is a free-tier account (drives discovery labels). */
  free_tier?: boolean;
  /**
   * Native reasoning-effort value for this participant's model (e.g. "xhigh").
   * Stored as the model's own native value, passed through unchanged by the
   * transport. Validated against the capabilities catalog at load time
   * (invalid values warn + are stripped from the effective config, never
   * hard-fail loading), then resolved again at run preparation against
   * the final constructed model and encoded into generation requests by
   * transports with an encoding channel (runtime spec:
   * docs/protocols/reasoning-effort-runtime.md). The requested/effective
   * pair is reported per run (MCP job runtime_metadata, CLI summary).
   */
  reasoning_effort?: string;
  /** System prompt for this participant (anti-sycophancy etc.). */
  system_prompt?: string;
  /**
   * Restricted-read sandbox config (spec docs/protocols/cli-zero-tool-proof.md §5).
   * Only the claude-code transport reads this field; on codex-cli it is a
   * load-time error (no verified read-confinement recipe exists; see
   * docs/verification/codex-cli-restricted-read-probes.md), and on API
   * transports it is ignored with a load-time warning. The proxy URL carries no secret
   * (host-side localhost proxy), so no ${ENV_VAR} substitution is applied.
   * Note: configuring this field does NOT admit the participant for
   * deliberation — admission still requires verified evidence (see
   * src/admission/evidence.ts). Unconfigured claude-code participants keep
   * direct mode.
   */
  restricted_read?: {
    /** Host-side auth proxy URL, e.g. http://127.0.0.1:8080. */
    proxy_url: string;
    /** Env var the CLI reads for its base URL (default ANTHROPIC_BASE_URL). */
    proxy_env_var?: string;
    /** Real host $HOME to cover (default process.env.HOME). */
    home_dir?: string;
    /** Additional host trees to cover (repo, state dir). */
    cover_dirs?: string[];
    /** Host trees re-bound read-only after covering (CLI install subtrees under a covered tree). */
    keep_dirs?: string[];
  };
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

/**
 * A named gateway connection (S3): fixed endpoint + wire protocol +
 * route profile + auth reference. The endpoint is origin-only; profiles
 * map full upstream paths. Shape validation lives in the loader; the
 * four-state auth resolution lives in src/connections/auth-resolver.ts.
 */
export interface ConnectionConfig {
  endpoint: string;
  wire_protocol: string;
  route_profile: string;
  auth_ref?: string;
}

/**
 * A named auth declaration (S3). `none` = explicitly open (no
 * credential); `credential` = scheme + witan credential reference.
 * A connection without auth_ref resolves to `unknown`, never to
 * no-auth: only an explicit `none` declaration means "no credential".
 */
export interface AuthDeclaration {
  /**
   * 'none' = explicit no-auth; 'credential' = a credential reference;
   * 'unknown' = explicitly undeclared (resolves to state 'unknown',
   * never admitted). An absent or empty declaration is not a mode.
   */
  mode: 'none' | 'credential' | 'unknown';
  scheme?: string;
  credential_ref?: { store: 'witan'; id: string };
}

export interface WitanConfig {
  version: number;
  participants: Record<string, ParticipantConfig>;
  roles: RolesConfig;
  deliberation?: {
    max_rounds?: number;
  };
  /** 共识协议 v2 配置段（可选；缺省用文档 §9 默认值）。 */
  consensus_v2?: ConsensusV2Config;
  /** Gateway connections (S3, optional). */
  connections?: Record<string, ConnectionConfig>;
  /** Auth declarations referenced by connections (S3, optional). */
  auth?: Record<string, AuthDeclaration>;
}

export const DEFAULT_CONFIG: WitanConfig = {
  version: 1,
  participants: {
    // Example only — replace with your own subscriptions.
    'gpt-main': { transport: 'codex-cli' },
    'gemini-free': {
      transport: 'gemini-api',
      model: 'gemini-3.8-flash',
      api_key: '${GOOGLE_API_KEY}',
      quota: { rpm: 10 },
    },
  },
  roles: {
    deliberators: ['gpt-main', 'gemini-free'],
    decider: 'gpt-main',
    summarizer: 'gpt-main',
    verifier: 'gemini-free',
  },
  deliberation: { max_rounds: 3 },
};
