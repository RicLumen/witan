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
/**
 * Loadable pool-identity label. `declared` is a config statement.
 * `unknown` means the identity was not stated. `verified` is not a
 * member: evidence binding has not landed, and that word would be read
 * as attribution already checked (UAA-L08). A historical stored
 * `verified` is read back as `declared`, not kept.
 */
export type QuotaPoolState = 'declared' | 'unknown';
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
  /**
   * Config statement of pool identity: `declared` or `unknown`.
   * `verified` is rejected at load until evidence binding lands (UAA-L08).
   */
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

/**
 * Pool identity on a connection. Same fields as a ledger observation.
 * rpm/rpd stay on the participant: they are scheduling hints, not the pool.
 */
export type QuotaPool = PoolObservation;

/**
 * What production generation a connection is allowed to perform.
 * `responses` is the official OpenAI Responses connection.
 * `gemini` is the official Gemini streamGenerateContent connection.
 * Other generation names, including anthropic, stay rejected (UAA-L19).
 */
export type ConnectionGeneration = 'chat' | 'none' | 'responses' | 'gemini';

export interface ConnectionCapability {
  /**
   * `chat` may generate chat. `responses` may generate on the official
   * OpenAI Responses profile. `gemini` may generate on the official
   * Gemini stream profile. `none` is not a generation endpoint.
   * Anthropic generation stays rejected.
   */
  generation: ConnectionGeneration;
  /** API and gateway connections are constructed with no tools. */
  tools: 'none';
  /** Declared model names. Discovery may list more. Not a generation path. */
  models?: string[];
  /** Declared native reasoning-effort names. Not a second effort catalog. */
  reasoning_efforts?: string[];
}

/** Receipt visibility declared on the connection. The transport still sets the receipt source. */
export type ConnectionVisibility = 'direct' | 'gateway';

export interface ParticipantConfig {
  /** Transport: 'codex-cli' | 'claude-code' | 'gemini-cli' | 'openai-compatible' | 'anthropic-api' | 'gemini-api' | 'mock' */
  transport: string;
  /** Model id as the transport expects. Omit for CLI transports that pick their own default. */
  model?: string;
  /** Base URL override (relays, custom endpoints). Protocol-neutral: any OpenAI-compatible endpoint works. */
  base_url?: string;
  /** API key (supports ${ENV_VAR} substitution). Omit for subscription transports. */
  api_key?: string;
  /**
   * Name of a connection in config.connections. Gateway transport
   * requires it. claude-code restricted_read uses it for the auth
   * proxy: the connection endpoint is the proxy origin.
   */
  connection?: string;
  /**
   * Legacy declaration. The loader still accepts `direct` | `gateway` |
   * `unknown` so an old config loads, but the value does not set the
   * receipt source (UAA-L06). The transport does: `gateway` is always
   * `gateway`; `openai-compatible` is `direct` only when neither
   * `base_url` nor `OPENAI_BASE_URL` is set, and `unknown` otherwise.
   * A custom base URL is not relabeled `gateway` by this field.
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
  /**
   * Per-call generation deadline in milliseconds. Omit for 10 minutes,
   * the same bound the CLI transports use. A positive integer no larger
   * than Node's setTimeout ceiling. Wins over the connection's value.
   * There is no "disable": a call without a deadline hangs.
   */
  call_timeout_ms?: number;
  /** System prompt for this participant (anti-sycophancy etc.). */
  system_prompt?: string;
  /**
   * CLI sandbox directories only (UAA-L18). The auth proxy is the
   * participant's connection endpoint, not a field here. Only the
   * claude-code transport reads this; on codex-cli it is a load-time
   * error (no verified read-confinement recipe exists; see
   * docs/verification/codex-cli-restricted-read-probes.md), and on API
   * transports it is ignored with a load-time warning. Configuring this
   * field does NOT admit the participant — admission still requires
   * verified evidence (see src/admission/evidence.ts). Unconfigured
   * claude-code participants keep direct mode.
   */
  restricted_read?: {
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
  /** Wire id. The spec's "wire"; there is no second field. */
  wire_protocol: string;
  route_profile: string;
  auth_ref?: string;
  /**
   * Generation deadline for participants on this connection, in
   * milliseconds. A participant `call_timeout_ms` wins. Omit for the
   * 10-minute default. Same range as the participant field.
   */
  call_timeout_ms?: number;
  /**
   * Declared pool identity. `pool_state` is `declared` or `unknown`
   * only (UAA-L08). Magpie presets write `unknown` and do not copy
   * live magpie windows into `remaining`.
   */
  quota_pool?: QuotaPool;
  /**
   * Omitted in a legacy file. The loader fills chat wire with
   * `{ generation: 'chat', tools: 'none' }` and any other wire with
   * `{ generation: 'none', tools: 'none' }`.
   */
  capability?: ConnectionCapability;
  /**
   * Omitted in a legacy file. The loader fills `gateway`. A gateway
   * participant cannot point at `direct`: that would claim the
   * receipt source the transport refuses to relabel (UAA-L06).
   */
  visibility?: ConnectionVisibility;
  /**
   * CLI auth-proxy only: env var the sandboxed CLI reads for its base
   * URL. Absent on gateway connections. claude-code uses
   * ANTHROPIC_BASE_URL when this is omitted; the wrapper does not.
   */
  proxy_env_var?: string;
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

/** v1 rounds when `deliberation.max_rounds` is omitted. Explicit config and `--rounds` still win. */
export const DEFAULT_MAX_ROUNDS = 2;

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
  deliberation: { max_rounds: DEFAULT_MAX_ROUNDS },
};
