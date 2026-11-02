/**
 * Checkpoint & resume types, validation, and the frozen-participant
 * projection (spec: docs/protocols/checkpoint-resume.md).
 *
 * Two hard rules live here, not in callers:
 * 1. A checkpoint never carries credential material. The frozen
 *    projection is an explicit allowlist: api_key is never copied,
 *    and a base_url carrying URL-embedded auth is stripped (with a
 *    flag) instead of frozen verbatim. Resume resolves credentials
 *    fresh from current config/sources for the frozen ids.
 * 2. Pending is a discriminated record, never a bare output: a
 *    single-call stage's result is { ok: true, output } or
 *    { ok: false, error }; absence means "not executed, re-issue".
 *    A cancelled call is never recorded (cancelled != failed).
 */
import type { AuthDeclaration, ConnectionConfig, ParticipantConfig, SubscriptionQuota } from '../config/types.js';
import { coerceStoredPoolState, effectiveQuota } from '../config/pool-state.js';
import { checkFrozenBinding, type FrozenConnectionBinding } from '../connections/admission.js';
import type { ResolvedConnection } from '../connections/auth-resolver.js';
import type { AuthScheme } from '../auth/token-manager.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import type { CallSnapshot, DocumentManifest } from '../admission/manifest.js';
import { manifestIdForEntries } from '../admission/manifest.js';
import type {
  ConfirmationVote,
  ConsensusActionItem,
  ConsensusDissent,
  ConsensusV2Config,
  FinalPackageSnapshot,
  ProposalEnvelope,
  RiskRecord,
  ValidBallot,
} from '../consensus/types.js';
import type { RankedCandidate } from '../consensus/host.js';
// Runtime imports from host.js are cycle-free (host imports only
// node:crypto and type-only modules); the validator recomputes the
// material hash and the consensus level instead of trusting them.
import {
  canonicalize,
  computeConsensusLevel,
  materialHash,
  requiredDissentIds,
  sha256Hex,
} from '../consensus/host.js';
import type { AttemptUsage } from '../consensus/metering.js';
import type { InformationGap, RoundResult, StageStatus, VerificationResult } from './output.js';
import type { ProviderReceipt } from '../providers/types.js';

/**
 * Resume refusal: the checkpoint is valid but the resume attempt must not
 * proceed (evidence re-verification failed, frozen call docs mismatched,
 * sandbox config dropped). Unlike an ordinary failure, a refusal must
 * NOT consume the checkpoint: JobManager deletes the job record and keeps
 * the checkpoint so the operator can retry after fixing the cause.
 */
export class ResumeRefusedError extends Error {
  override name = 'ResumeRefusedError' as const;
  constructor(message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------- types

export interface FrozenParticipant {
  id: string;
  transport: string;
  model?: string;
  base_url?: string;
  /** Set when base_url carried URL-embedded auth that was stripped; resume must refuse. */
  base_url_auth_stripped?: boolean;
  /** True when the participant had non-empty credential material at freeze time (presence only, never the value). */
  had_credential?: boolean;
  reasoning_effort?: string;
  system_prompt?: string;
  quota?: SubscriptionQuota;
  quota_group?: string;
  free_tier?: boolean;
  /**
   * Gateway transport only: the frozen connection name. Resume refuses
   * when the current participant names a different connection (or none).
   */
  connection?: string;
  /**
   * Gateway transport only: the frozen connection identity (endpoint,
   * wire protocol, profile, scheme, credential id — never secret
   * material). Resume re-derives the current binding from current
   * config and runs checkFrozenBinding: an endpoint/profile/scheme/
   * credential switch refuses resume instead of silently re-pointing
   * the deliberation at a different backend (round-2 fix).
   */
  connection_binding?: FrozenConnectionBinding;
  /**
   * Frozen sandbox directories. The proxy lives on the connection and
   * is re-read at resume; a legacy checkpoint may still carry
   * proxy_url / proxy_env_var, which are shape-checked and ignored.
   */
  restricted_read?: {
    home_dir?: string;
    cover_dirs?: string[];
    keep_dirs?: string[];
    /** Legacy checkpoints only. Not copied onto the rebuilt provider. */
    proxy_url?: string;
    proxy_env_var?: string;
  };
}

export interface FrozenRoster {
  deliberators: string[];
  decider: string;
  /**
   * v1-only roles: v2 has no summarizer/verifier seats, so v2 rosters
   * omit them. v1 validation requires summarizer and summarizerFallback
   * (see validateFrozenRoster). CheckpointV1 stores that seat as
   * V1FrozenRoster; this shared shape stays optional for v2.
   */
  summarizer?: string;
  summarizerFallback?: boolean;
  verifier?: string | null;
  degraded: { id: string; reason?: string; detail?: string }[];
  participants: FrozenParticipant[];
}

/** v1 roster after validation: the summarizer seat is required, not optional. */
export type V1FrozenRoster = FrozenRoster & {
  summarizer: string;
  summarizerFallback: boolean;
};

export interface PendingRoundResponse {
  ok: boolean;
  text?: string;
  error?: string;
  /** The settled attempt's receipt, when recorded (S0 §5). */
  receipt?: ProviderReceipt;
}

/**
 * Frozen call docs for one in-flight call (spec §6): the manifest +
 * snapshot captured at publish time, before spawn. Keyed by participant
 * id in v1 (one in-flight call per participant per phase) and by the
 * call key (`what`) in v2. On resume, a re-issued call whose frozen
 * entry exists must verify the supplier's fresh docs against it
 * (verifyCallDocs); mismatch or a missing entry for a call that was
 * in flight → refuse resume. No entry means the call was never issued
 * (fresh next-phase call), which needs no gate.
 */
export interface PendingCallDocs {
  manifest: DocumentManifest;
  snapshot: CallSnapshot;
}

export interface PendingStage {
  /** Stage in progress: v1 'round:N' | 'summarize' | 'verify' | 'decide'; v2 a phase name. */
  phase: string;
  /** Per-participant settled round outputs (success and genuine failure). Absent = not executed. */
  responses?: Record<string, PendingRoundResponse>;
  /** Per-receiver anonymized views, computed once at round start; re-issues reuse them verbatim. */
  /** `own` marks the recipient's own previous-round reply. Absent on checkpoints frozen before that field existed. */
  views?: Record<string, { name: string; text: string; own?: boolean }[]>;
  /** Settled single-call-stage result; absent = not executed. */
  result?: { ok: true; output: string; receipt?: ProviderReceipt } | { ok: false; error: string; receipt?: ProviderReceipt };
  /**
   * v2 phase 2 only: per-voter anonymized label mapping (voter →
   * label → proposal_id), frozen once at phase start. Ballot
   * interpretation depends on it, so a resumed run must reuse the
   * paused run's maps for restored voters — re-shuffling would
   * silently re-target their ranked labels (v1's frozen-views rule,
   * same problem). Absent = no phase-2 mapping frozen yet.
   */
  labelMaps?: Record<string, Record<string, string>>;
  /** Frozen docs of calls in flight when the checkpoint was written. */
  callDocs?: Record<string, PendingCallDocs>;
}

/** v1 engine state at a completed phase boundary. */
export interface V1CheckpointState {
  rounds: RoundResult[];
  summaryMarkdown: string;
  /** 'skipped' here means "stage not yet run" (pre-summarize checkpoints). */
  summaryStatus: StageStatus['status'];
  /** The summarizer attempt's receipt, when recorded (S0 §5). */
  summaryReceipt?: ProviderReceipt;
  /** null before the verify stage has run. */
  verification: VerificationResult | null;
  stages: StageStatus[];
  parseErrors: string[];
  degraded: { id: string; reason?: string; detail?: string }[];
  startedAt: string;
  /**
   * id → anonymous tag, assigned once for the run. Absent on checkpoints
   * written before the map existed; resume then assigns a fresh map for
   * remaining model-facing text. Present maps are reused verbatim.
   */
  participantLabels?: Record<string, string>;
}

/** v2 direction in checkpoint (serialized) form: authorSet is a string[] on disk, a Set in memory. */
export interface V2DirectionSnapshot {
  direction_id: string;
  members: string[];
  representative: string;
  merged_from: string[];
  co_authors: string[];
  authorSet: string[];
  top1: number;
  score: number;
}

/** v2 refined-direction product (one entry of the refined map). */
export interface V2RefinedSnapshot {
  actions: ConsensusActionItem[];
  conclusion: string;
  peerReview: 'ok' | 'failed' | 'skipped_unavailable';
}

/**
 * v2 engine state at a completed phase boundary (item 4 slice 2; this
 * closes the spec's "v2 断点 state 的精确字段集" open item).
 *
 * Cumulative by phase: every checkpoint carries the base fields plus
 * all products of completed phases. Phase products are OPTIONAL in the
 * type (absent = phase not completed yet); validateV2CheckpointState
 * enforces the per-phase required set, so a checkpoint can never claim
 * a phase without its products.
 *
 * Deliberately NOT stored: evidenceTable (recomputable from
 * candidateCatalog + validBallots + proposals + risks), filteredTop1Pre
 * and selectionRiskScope (phase-5-internal only), audit EVENTS
 * (prefix digest only, see audit_digest), and providers (rebuilt from
 * frozen_roster + fresh credentials).
 */
export interface V2CheckpointState {
  startedAt: string;
  runId: string;
  /** Admission summary; never null on a checkpoint (admission precedes phase 1). */
  admission: { upper: number; nominal: number };
  /**
   * Completed phases in order. The wire type admits the full Ctx
   * status union (the engine's live array has it); the validator
   * restricts checkpoint phases[] to ok|partial — a failed phase ends
   * the run and never checkpoints.
   */
  phases: { phase: string; status: 'ok' | 'partial' | 'failed' | 'skipped'; detail?: string }[];
  parseErrors: string[];
  degraded: { id: string; reason?: string; detail?: string }[];
  /** Frozen voter set E (proposal authors in proposal order). */
  frozenE: string[];
  /** Frozen resolved consensus parameters (protocol behavior must not drift across resume). */
  consensus_v2: Required<ConsensusV2Config>;
  /** CallBudget counts per class (logical calls; the v2 result's callsMade). */
  calls: Record<string, number>;
  /** TokenBudget snapshot (consumed + admission bound). */
  tokens: { consumed: number; bound: number };
  usage: AttemptUsage[];
  risks: RiskRecord[];
  pendingRisks: RiskRecord[];
  finalGaps: InformationGap[];
  finalGapsBlock: boolean;
  // Phase 1 products
  proposals?: ProposalEnvelope[];
  // Phase 2 products
  validBallots?: ValidBallot[];
  ranked?: RankedCandidate[];
  selected?: RankedCandidate[];
  K_eff?: number;
  // Phase 3 products
  directions?: V2DirectionSnapshot[];
  candidateCatalog?: V2DirectionSnapshot[];
  dirIndex?: [string, string][];
  grayPairsUsed?: number;
  // Phase 4 products
  refined?: [string, V2RefinedSnapshot][];
  directionBlocked?: string[];
  /** Viable direction ids, in directions order (resolved via candidateCatalog on restore). */
  viable?: string[];
  // Phase 5 products
  selectedDirectionId?: string;
  decisionRationale?: string;
  finalPkg?: { conclusion: string; actions: ConsensusActionItem[]; confidence: 'high' | 'medium' | 'low' };
  dissentItems?: ConsensusDissent[];
  mergedIds?: string[];
  snapshot?: FinalPackageSnapshot;
  material_hash?: string;
  materialVersion?: number;
  // Phase 6 products (checkpoint emitted after final_validation, before assembly)
  confirmRound?: number;
  revotesUsed?: number;
  finalA?: number;
  respondents?: number;
  accepts?: string[];
  /** Never null on a phase6 checkpoint (a null level ends the run before final_validation). */
  level?: 'unanimous' | 'supermajority' | 'plurality_decider';
  /** Present (possibly null) on a phase6 checkpoint: null = level granted without an authorize call. */
  authorized?: 'authorize' | 'refuse' | 'undecidable' | null;
  /**
   * Final-round confirmation ballots. Absent on checkpoints written before
   * the field existed; resume then reports an empty list.
   */
  confirmVotes?: ConfirmationVote[];
}

interface CheckpointBase {
  schema_version: 1;
  job_id: string;
  phase: string;
  state: unknown;
  /** Only on graceful-pause checkpoints; crash checkpoints never carry it (memory-only). */
  pending?: PendingStage;
  /** Scheduler attempt count at checkpoint time; resume seeds from it (report scope). */
  calls_made: number;
  topic: string;
  frozen_roster: FrozenRoster;
  runtime_metadata?: EffortDiagnostic[];
  updated_at: string;
  /**
   * Security-failure terminal marker (spec §6): a run that aborted on a
   * security failure must never resume. Engines never write a checkpoint
   * with this set (they abort instead); the field exists so a checkpoint
   * that somehow carries it is refused at resume validation, and so the
   * runner can persist the marker on the job record.
   */
  security_failed?: boolean;
}

/** v1 checkpoint: max_rounds + full roles are mandatory. */
export interface CheckpointV1 extends CheckpointBase {
  protocol: 'v1';
  frozen_roster: V1FrozenRoster;
  /** Last completed phase boundary: 'preflight' | 'round:N' | 'summarize' | 'verify'. */
  phase: string;
  max_rounds: number;
  roles: { deliberators: string[]; decider: string; summarizer: string; verifier: string };
  audit_digest?: { count: number; tail: string };
}

/** v2 checkpoint: no max_rounds (v2 loops are bounded by consensus_v2 params, frozen in state). */
export interface CheckpointV2 extends CheckpointBase {
  protocol: 'v2';
  /** Last completed phase boundary: a phase name ('phase1'..'phase6'). */
  phase: string;
  roles: { deliberators: string[]; decider: string; summarizer?: string; verifier?: string };
  /** v2 REQUIRED: the audit prefix digest (event count + tail hash). The resumed ledger chains from it. */
  audit_digest: { count: number; tail: string };
}

export type Checkpoint = CheckpointV1 | CheckpointV2;

// ------------------------------------------------------- frozen projection

const USERINFO_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/]*@/;

/**
 * Strip credentials embedded in a base URL; undefined when none are
 * present. WHATWG URL parsing comes first: it accepts lenient spellings
 * (a single slash, tabs, backslashes for special schemes) that a
 * literal `scheme://` regex misses — e.g. `https:/user:pass@host/v1`
 * still parses with a username. Unparseable inputs (e.g. bare
 * host:port) fall back to the regex.
 */
function stripEmbeddedCredentials(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.username !== '' || url.password !== '') {
      url.username = '';
      url.password = '';
      return url.href;
    }
    return undefined;
  } catch {
    return USERINFO_RE.test(raw) ? raw.replace(USERINFO_RE, '$1') : undefined;
  }
}

/**
 * Freeze a connection's declared identity (round-2 fix). Only
 * non-secret identity: endpoint, wire protocol, profile, scheme,
 * credential id. Returns undefined when the connection is not
 * declared; the factory refuses undeclared connections at run
 * preparation, so a frozen roster normally always carries a binding
 * for gateway participants.
 */
export function freezeConnectionBinding(
  name: string,
  connections: Record<string, ConnectionConfig> | undefined,
  auth: Record<string, AuthDeclaration> | undefined
): FrozenConnectionBinding | undefined {
  const conn = connections?.[name];
  if (!conn) return undefined;
  const base = {
    name,
    endpoint: conn.endpoint,
    wireProtocol: conn.wire_protocol,
    routeProfile: conn.route_profile,
  };
  const decl = conn.auth_ref !== undefined ? auth?.[conn.auth_ref] : undefined;
  if (decl?.mode === 'none') return { ...base, scheme: 'none', credentialId: '' };
  if (decl?.mode === 'credential' && decl.credential_ref !== undefined) {
    return { ...base, scheme: decl.scheme ?? '', credentialId: decl.credential_ref.id };
  }
  // Unknown / missing declaration: freeze an unresolvable marker.
  // Resume re-derives it and refuses (it is not a configured
  // credential). A credential that disappears while the declaration
  // is unchanged still matches this binding; resume then refuses
  // when the provider reports no_auth, before any call.
  return { ...base, scheme: '', credentialId: '' };
}

/**
 * Re-derive a ResolvedConnection from current declarations for the
 * resume-time checkFrozenBinding call. Credential existence is NOT
 * re-verified here (no store at this layer); the factory resolves and
 * refuses unconfigured connections at provider construction, after
 * the binding comparison has already refused silent switches.
 */
export function currentConnectionForBinding(
  name: string,
  connections: Record<string, ConnectionConfig> | undefined,
  auth: Record<string, AuthDeclaration> | undefined
): ResolvedConnection | undefined {
  const conn = connections?.[name];
  if (!conn) return undefined;
  const base = {
    name,
    endpoint: conn.endpoint,
    wireProtocol: conn.wire_protocol,
    routeProfile: conn.route_profile,
  };
  const decl = conn.auth_ref !== undefined ? auth?.[conn.auth_ref] : undefined;
  if (decl?.mode === 'none') return { ...base, auth: { state: 'no-auth' as const } };
  if (decl?.mode === 'credential' && decl.credential_ref !== undefined) {
    return {
      ...base,
      auth: { state: 'configured' as const, scheme: (decl.scheme ?? '') as AuthScheme, credentialRef: decl.credential_ref },
    };
  }
  if (decl?.mode === 'unknown') return { ...base, auth: { state: 'unknown' as const } };
  return { ...base, auth: { state: 'invalid' as const, reason: 'missing-ref' as const } };
}

/** Re-run the frozen binding check for a resumed gateway participant. */
export function checkResumedConnectionBinding(
  frozen: FrozenParticipant,
  connections: Record<string, ConnectionConfig> | undefined,
  auth: Record<string, AuthDeclaration> | undefined
): { ok: boolean; reason?: string } {
  if (frozen.connection_binding === undefined) {
    return { ok: false, reason: 'frozen gateway binding predates binding freeze' };
  }
  const current = currentConnectionForBinding(frozen.connection_binding.name, connections, auth);
  if (!current) {
    return { ok: false, reason: `connection "${frozen.connection_binding.name}" is no longer declared` };
  }
  return checkFrozenBinding(frozen.connection_binding, current);
}

/** Project a loader-resolved participant config to its freezable subset. Never copies api_key. */
export function projectFrozenParticipant(
  id: string,
  cfg: ParticipantConfig,
  connections?: Record<string, ConnectionConfig>,
  auth?: Record<string, AuthDeclaration>
): FrozenParticipant {
  if (typeof cfg.transport !== 'string' || !cfg.transport) {
    throw new Error(`checkpoint: participant "${id}" has no transport; cannot freeze roster`);
  }
  const out: FrozenParticipant = { id, transport: cfg.transport };
  if (cfg.model !== undefined) out.model = cfg.model;
  if (cfg.transport === 'gateway' && cfg.connection !== undefined) {
    out.connection = cfg.connection;
    const binding = freezeConnectionBinding(cfg.connection, connections, auth);
    if (binding !== undefined) out.connection_binding = binding;
  }
  if (cfg.base_url !== undefined) {
    // Trim first: leading whitespace defeats a start-anchored userinfo
    // check and would freeze embedded auth verbatim.
    const baseUrl = cfg.base_url.trim();
    const stripped = stripEmbeddedCredentials(baseUrl);
    if (stripped !== undefined) {
      out.base_url = stripped;
      out.base_url_auth_stripped = true;
    } else {
      out.base_url = baseUrl;
    }
  }
  if (cfg.reasoning_effort !== undefined) out.reasoning_effort = cfg.reasoning_effort;
  if (cfg.system_prompt !== undefined) out.system_prompt = cfg.system_prompt;
  // Field-by-field: a spread would copy any extra key a caller smuggled
  // into quota (e.g. a nested credential) straight into the checkpoint.
  // The subscription fields are allowlisted the same way.
  const mergedQuota = effectiveQuota(cfg, cfg.connection ? connections?.[cfg.connection] : undefined);
  if (mergedQuota !== undefined) {
    const quota: SubscriptionQuota = {};
    if (mergedQuota.rpm !== undefined) quota.rpm = mergedQuota.rpm;
    if (mergedQuota.rpd !== undefined) quota.rpd = mergedQuota.rpd;
    if (mergedQuota.billing_type !== undefined) quota.billing_type = mergedQuota.billing_type;
    if (mergedQuota.pool_state !== undefined) quota.pool_state = mergedQuota.pool_state;
    if (mergedQuota.window !== undefined) quota.window = mergedQuota.window;
    if (mergedQuota.reset_at !== undefined) quota.reset_at = mergedQuota.reset_at;
    if (mergedQuota.remaining !== undefined) quota.remaining = mergedQuota.remaining;
    if (mergedQuota.remaining_unit !== undefined) quota.remaining_unit = mergedQuota.remaining_unit;
    if (mergedQuota.remaining_source !== undefined) quota.remaining_source = mergedQuota.remaining_source;
    if (mergedQuota.remaining_observed_at !== undefined) quota.remaining_observed_at = mergedQuota.remaining_observed_at;
    if (mergedQuota.max_concurrency !== undefined) quota.max_concurrency = mergedQuota.max_concurrency;
    out.quota = quota;
  }
  if (cfg.quota_group !== undefined) out.quota_group = cfg.quota_group;
  if (cfg.free_tier !== undefined) out.free_tier = cfg.free_tier;
  // Field-by-field, same rule as quota: never spread the whole object.
  if (cfg.restricted_read !== undefined) {
    const rr: NonNullable<FrozenParticipant['restricted_read']> = {};
    if (cfg.restricted_read.home_dir !== undefined) rr.home_dir = cfg.restricted_read.home_dir;
    if (cfg.restricted_read.cover_dirs !== undefined) rr.cover_dirs = [...cfg.restricted_read.cover_dirs];
    if (cfg.restricted_read.keep_dirs !== undefined) rr.keep_dirs = [...cfg.restricted_read.keep_dirs];
    out.restricted_read = rr;
  }
  out.had_credential = cfg.api_key !== undefined && cfg.api_key !== '';
  return out;
}

// ------------------------------------------------------------- validation

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(msg: string): never {
  throw new Error(`checkpoint: ${msg}`);
}

function reqString(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v) fail(`${field} must be a non-empty string`);
  return v as string;
}

/** Required string that may legitimately be empty (a settled call can return ''). */
function reqStringAllowEmpty(v: unknown, field: string): string {
  if (typeof v !== 'string') fail(`${field} must be a string`);
  return v as string;
}

function optString(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') fail(`${field} must be a string`);
  return v;
}

function reqInt(v: unknown, field: string, min: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) fail(`${field} must be an integer >= ${min}`);
  return v;
}

function validUsageNumber(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v) && (v as number) >= 0;
}

/**
 * Receipt shape validation (S1 round-1 P1-1/P2-3): a present receipt must
 * be well-formed — requested model, reported model-or-null, usage with a
 * known basis and finite non-negative numbers, known source. Absent
 * receipts stay absent (old records); malformed ones fail closed rather
 * than flowing into receiptUsageLabel() or the budget.
 */
function validateReceipt(v: unknown, field: string): ProviderReceipt {
  if (!isObj(v)) fail(`${field} must be an object`);
  const o = v as Record<string, unknown>;
  if (typeof o.requestedModel !== 'string' || !o.requestedModel) fail(`${field}.requestedModel must be a non-empty string`);
  if (!(o.reportedModel === null || (typeof o.reportedModel === 'string' && o.reportedModel))) {
    fail(`${field}.reportedModel must be a non-empty string or null`);
  }
  if (!isObj(o.usage)) fail(`${field}.usage must be an object`);
  const u = o.usage as Record<string, unknown>;
  if (u.basis !== 'reported' && u.basis !== 'estimated' && u.basis !== 'unknown') {
    fail(`${field}.usage.basis must be reported|estimated|unknown`);
  }
  for (const k of ['input', 'output', 'cached', 'reasoning']) {
    if (u[k] !== undefined && !validUsageNumber(u[k])) fail(`${field}.usage.${k} must be a finite number >= 0 when present`);
  }
  if (o.responseId !== undefined && typeof o.responseId !== 'string') fail(`${field}.responseId must be a string when present`);
  if (o.source !== 'direct' && o.source !== 'gateway' && o.source !== 'unknown') {
    fail(`${field}.source must be direct|gateway|unknown`);
  }
  if (o.upstreamReported !== undefined && typeof o.upstreamReported !== 'boolean') {
    fail(`${field}.upstreamReported must be a boolean when present`);
  }
  validateGatewayReported(o.gatewayReported, field);
  validateHops(o.hops, field);
  return v as unknown as ProviderReceipt;
}

function validateUsageFields(u: Record<string, unknown>, field: string): void {
  if (u.basis !== 'reported' && u.basis !== 'estimated' && u.basis !== 'unknown') {
    fail(`${field}.basis must be reported|estimated|unknown`);
  }
  for (const k of ['input', 'output', 'cached', 'reasoning']) {
    if (u[k] !== undefined && !validUsageNumber(u[k])) fail(`${field}.${k} must be a finite number >= 0 when present`);
  }
}

function validateHops(v: unknown, field: string): void {
  if (v === undefined) return;
  if (!Array.isArray(v) || v.length === 0) fail(`${field}.hops must be a non-empty array when present`);
  for (let i = 0; i < v.length; i++) {
    const hop = v[i];
    if (!isObj(hop) || Object.keys(hop).some((k) => k !== 'usage')) fail(`${field}.hops[${i}] must be { usage }`);
    if (!isObj(hop.usage)) fail(`${field}.hops[${i}].usage must be an object`);
    validateUsageFields(hop.usage as Record<string, unknown>, `${field}.hops[${i}].usage`);
  }
}

/** X-Magpie-* identity copied onto a receipt. Unknown keys are refused. */
function validateGatewayReported(v: unknown, field: string): void {
  if (v === undefined) return;
  if (!isObj(v)) fail(`${field}.gatewayReported must be an object when present`);
  if (Object.keys(v).some((k) => k !== 'provider' && k !== 'model')) {
    fail(`${field}.gatewayReported has an unknown field`);
  }
  for (const k of ['provider', 'model'] as const) {
    if (v[k] !== undefined && (typeof v[k] !== 'string' || !(v[k] as string).trim())) {
      fail(`${field}.gatewayReported.${k} must be a non-empty string when present`);
    }
  }
}

function optReceipt(v: unknown, field: string): ProviderReceipt | undefined {
  if (v === undefined) return undefined;
  return validateReceipt(v, field);
}

function validatePending(v: unknown): PendingStage {
  if (!isObj(v)) fail('pending must be an object');
  const phase = reqString(v.phase, 'pending.phase');
  const pending: PendingStage = { phase };
  if (v.responses !== undefined) {
    if (!isObj(v.responses)) fail('pending.responses must be an object');
    const responses: Record<string, PendingRoundResponse> = {};
    for (const [k, r] of Object.entries(v.responses)) {
      if (!isObj(r) || typeof r.ok !== 'boolean') fail(`pending.responses[${k}].ok must be a boolean`);
      responses[k] = {
        ok: r.ok, text: optString(r.text, `pending.responses[${k}].text`), error: optString(r.error, `pending.responses[${k}].error`),
        receipt: optReceipt(r.receipt, `pending.responses[${k}].receipt`),
      };
    }
    pending.responses = responses;
  }
  if (v.views !== undefined) {
    if (!isObj(v.views)) fail('pending.views must be an object');
    const views: Record<string, { name: string; text: string; own?: boolean }[]> = {};
    for (const [k, view] of Object.entries(v.views)) {
      if (!Array.isArray(view) || view.some((e) => !isObj(e) || typeof e.name !== 'string' || typeof e.text !== 'string' ||
          (e.own !== undefined && typeof e.own !== 'boolean'))) {
        fail(`pending.views[${k}] must be an array of { name, text, own?: boolean }`);
      }
      views[k] = view as { name: string; text: string; own?: boolean }[];
    }
    pending.views = views;
  }
  if (v.labelMaps !== undefined) {
    if (!isObj(v.labelMaps)) fail('pending.labelMaps must be an object');
    const labelMaps: Record<string, Record<string, string>> = {};
    for (const [voter, map] of Object.entries(v.labelMaps)) {
      if (!isObj(map) || Object.values(map).some((pid) => typeof pid !== 'string')) {
        fail(`pending.labelMaps[${voter}] must be an object of label → proposal_id strings`);
      }
      labelMaps[voter] = map as Record<string, string>;
    }
    pending.labelMaps = labelMaps;
  }
  if (v.callDocs !== undefined) {
    if (!isObj(v.callDocs)) fail('pending.callDocs must be an object');
    const callDocs: Record<string, PendingCallDocs> = {};
    for (const [k, entry] of Object.entries(v.callDocs)) {
      if (!isObj(entry) || !isObj(entry.manifest) || !isObj(entry.snapshot)) fail(`pending.callDocs[${k}] must be { manifest, snapshot }`);
      const m = entry.manifest as Record<string, unknown>;
      if (typeof m.id !== 'string' || !m.id || !Array.isArray(m.entries) ||
          m.entries.some((e) => !isObj(e) || typeof e.name !== 'string' || typeof e.bytes !== 'number' || typeof e.sha256 !== 'string')) {
        fail(`pending.callDocs[${k}].manifest must be { id, entries: [{ name, bytes, sha256 }] }`);
      }
      const s = entry.snapshot as Record<string, unknown>;
      if (typeof s.snapshotId !== 'string' || !s.snapshotId || typeof s.manifestId !== 'string' ||
          typeof s.participantId !== 'string' || typeof s.phase !== 'string' || typeof s.issuedAt !== 'number') {
        fail(`pending.callDocs[${k}].snapshot must be { snapshotId, manifestId, participantId, phase, issuedAt }`);
      }
      if (s.manifestId !== m.id) fail(`pending.callDocs[${k}].snapshot.manifestId must equal manifest.id`);
      if (manifestIdForEntries(m.entries) !== m.id) fail(`pending.callDocs[${k}].manifest entries inconsistent with manifest.id`);
      callDocs[k] = entry as unknown as PendingCallDocs;
    }
    pending.callDocs = callDocs;
  }
  if (v.result !== undefined) {
    if (!isObj(v.result) || typeof v.result.ok !== 'boolean') fail('pending.result.ok must be a boolean');
    // A settled call can legitimately return '' (or fail with an empty
    // message): rejecting it here would make a valid pause checkpoint
    // unresumable. Empty outputs flow into the existing parse-degrade
    // path on resume instead of failing validation.
    pending.result = v.result.ok
      ? { ok: true, output: reqStringAllowEmpty(v.result.output, 'pending.result.output'), receipt: optReceipt(v.result.receipt, 'pending.result.receipt') }
      : { ok: false, error: reqStringAllowEmpty(v.result.error, 'pending.result.error'), receipt: optReceipt(v.result.receipt, 'pending.result.receipt') };
  }
  return pending;
}

function validateFrozenRoster(v: unknown, protocol: 'v1'): V1FrozenRoster;
function validateFrozenRoster(v: unknown, protocol: 'v2'): FrozenRoster;
function validateFrozenRoster(v: unknown, protocol: 'v1' | 'v2'): V1FrozenRoster | FrozenRoster {
  if (!isObj(v)) fail('frozen_roster must be an object');
  if (!Array.isArray(v.deliberators) || v.deliberators.some((d) => typeof d !== 'string')) fail('frozen_roster.deliberators must be string[]');
  reqString(v.decider, 'frozen_roster.decider');
  // v1 requires the summarizer/verifier seats; v2 has no such seats and
  // omits them (if present on a v2 roster, they must still be well-typed).
  let v1Seat: { summarizer: string; summarizerFallback: boolean } | undefined;
  if (protocol === 'v1') {
    const summarizer = reqString(v.summarizer, 'frozen_roster.summarizer');
    if (typeof v.summarizerFallback !== 'boolean') fail('frozen_roster.summarizerFallback must be a boolean');
    v1Seat = { summarizer, summarizerFallback: v.summarizerFallback };
    if (v.verifier !== null && typeof v.verifier !== 'string') fail('frozen_roster.verifier must be a string or null');
  } else {
    if (v.summarizer !== undefined) reqString(v.summarizer, 'frozen_roster.summarizer');
    if (v.summarizerFallback !== undefined && typeof v.summarizerFallback !== 'boolean') fail('frozen_roster.summarizerFallback must be a boolean');
    if (v.verifier !== undefined && v.verifier !== null && typeof v.verifier !== 'string') fail('frozen_roster.verifier must be a string or null');
  }
  if (!Array.isArray(v.degraded) || v.degraded.some((d) => !isObj(d) || typeof d.id !== 'string')) fail('frozen_roster.degraded must be { id }[]');
  if (!Array.isArray(v.participants) || v.participants.some((p) => !isObj(p) || typeof p.id !== 'string' || typeof p.transport !== 'string')) {
    fail('frozen_roster.participants must be { id, transport }[]');
  }
  if ((v.participants as unknown[]).some((p) => isObj(p) && 'api_key' in p)) fail('frozen_roster.participants must never carry api_key');
  // Belt and braces for the projection above: a frozen base_url must
  // never carry embedded credentials, whatever spelling they used —
  // projection strips them, so any that survive are a bypass.
  for (const p of v.participants as unknown[]) {
    if (isObj(p) && typeof p.base_url === 'string' && stripEmbeddedCredentials(p.base_url.trim()) !== undefined) {
      fail('frozen_roster.participants[].base_url must never carry embedded credentials');
    }
  }
  if ((v.participants as unknown[]).some((p) => isObj(p) && 'had_credential' in p && typeof (p as Record<string, unknown>).had_credential !== 'boolean')) {
    fail('frozen_roster.participants[].had_credential must be a boolean');
  }
  for (const p of v.participants as unknown[]) {
    if (!isObj(p) || p.quota === undefined) continue;
    const q = p.quota as Record<string, unknown>;
    // UAA-L08: a checkpoint frozen while `verified` was still accepted is
    // readable. That token was never evidence, so resume sees `declared`
    // and does not keep the word.
    if (q.pool_state === 'verified') q.pool_state = coerceStoredPoolState(q.pool_state);
    const allowed = ['rpm', 'rpd', 'billing_type', 'pool_state', 'window', 'reset_at', 'remaining', 'remaining_unit', 'remaining_source', 'remaining_observed_at', 'max_concurrency'];
    if (!isObj(p.quota) || Object.keys(q).some((k) => !allowed.includes(k)) ||
        (q.rpm !== undefined && typeof q.rpm !== 'number') ||
        (q.rpd !== undefined && typeof q.rpd !== 'number') ||
        (q.billing_type !== undefined && q.billing_type !== 'api' && q.billing_type !== 'subscription') ||
        (q.pool_state !== undefined && q.pool_state !== 'declared' && q.pool_state !== 'unknown') ||
        (q.window !== undefined && (typeof q.window !== 'string' || !q.window.trim())) ||
        (q.reset_at !== undefined && (typeof q.reset_at !== 'string' || Number.isNaN(Date.parse(q.reset_at)))) ||
        (q.remaining !== undefined && (typeof q.remaining !== 'number' || !Number.isFinite(q.remaining) || (q.remaining as number) < 0)) ||
        (q.remaining_unit !== undefined && (typeof q.remaining_unit !== 'string' || !q.remaining_unit.trim())) ||
        (q.remaining_source !== undefined && q.remaining_source !== 'manual' && q.remaining_source !== 'gateway' && q.remaining_source !== 'upstream' && q.remaining_source !== 'unknown') ||
        (q.remaining_observed_at !== undefined && (typeof q.remaining_observed_at !== 'string' || Number.isNaN(Date.parse(q.remaining_observed_at)))) ||
        (q.max_concurrency !== undefined && (typeof q.max_concurrency !== 'number' || !Number.isInteger(q.max_concurrency) || (q.max_concurrency as number) <= 0))) {
      fail('frozen_roster.participants[].quota must contain only known subscription-quota fields with valid values');
    }
  }
  for (const p of v.participants as unknown[]) {
    if (!isObj(p) || p.connection_binding === undefined) continue;
    const b = p.connection_binding;
    if (!isObj(b) || typeof b.name !== 'string' || typeof b.endpoint !== 'string' ||
        typeof b.wireProtocol !== 'string' || typeof b.routeProfile !== 'string' ||
        typeof b.scheme !== 'string' || typeof b.credentialId !== 'string') {
      fail('frozen_roster.participants[].connection_binding must be { name, endpoint, wireProtocol, routeProfile, scheme, credentialId } strings');
    }
  }
  for (const p of v.participants as unknown[]) {
    if (!isObj(p) || p.restricted_read === undefined) continue;
    const rr = p.restricted_read;
    if (!isObj(rr) ||
        (rr.proxy_url !== undefined && (typeof rr.proxy_url !== 'string' || !rr.proxy_url)) ||
        (rr.proxy_env_var !== undefined && typeof rr.proxy_env_var !== 'string') ||
        (rr.home_dir !== undefined && typeof rr.home_dir !== 'string') ||
        (rr.cover_dirs !== undefined && (!Array.isArray(rr.cover_dirs) || rr.cover_dirs.some((d) => typeof d !== 'string'))) ||
        (rr.keep_dirs !== undefined && (!Array.isArray(rr.keep_dirs) || rr.keep_dirs.some((d) => typeof d !== 'string')))) {
      fail('frozen_roster.participants[].restricted_read must be sandbox directories, optionally with a legacy proxy_url string');
    }
  }
  const roster = v as unknown as FrozenRoster;
  return v1Seat ? { ...roster, ...v1Seat } : roster;
}

/** Validate the v1 engine state inside a checkpoint (shape + phase consistency). */
export function validateV1CheckpointState(v: unknown, phase: string, maxRounds: number): V1CheckpointState {
  if (!isObj(v)) fail('v1 state must be an object');
  if (!Array.isArray(v.rounds)) fail('v1 state.rounds must be an array');
  if (typeof v.summaryMarkdown !== 'string') fail('v1 state.summaryMarkdown must be a string');
  if (typeof v.summaryStatus !== 'string') fail('v1 state.summaryStatus must be a string');
  if (v.summaryReceipt !== undefined) validateReceipt(v.summaryReceipt, 'v1 state.summaryReceipt');
  if (v.verification !== null && !isObj(v.verification)) fail('v1 state.verification must be an object or null');
  if (isObj(v.verification) && (v.verification as Record<string, unknown>).receipt !== undefined) {
    validateReceipt((v.verification as Record<string, unknown>).receipt, 'v1 state.verification.receipt');
  }
  if (!Array.isArray(v.stages)) fail('v1 state.stages must be an array');
  if (!Array.isArray(v.parseErrors)) fail('v1 state.parseErrors must be an array');
  if (!Array.isArray(v.degraded)) fail('v1 state.degraded must be an array');
  if (typeof v.startedAt !== 'string' || !v.startedAt) fail('v1 state.startedAt must be a non-empty string');
  // Deep structure: an array-shaped shell is not enough — resume
  // dereferences these fields, so a null round entry (or a malformed
  // response/stage/verification) must fail here, at startup, instead of
  // crashing resume with a TypeError. Empty strings are allowed where
  // the engine can legitimately record them (texts, errors, details).
  const STAGE_NAMES = ['rounds', 'summarize', 'verify', 'decide'];
  const STAGE_STATES = ['ok', 'partial', 'skipped', 'failed', 'unknown'];
  for (let i = 0; i < (v.rounds as unknown[]).length; i++) {
    const r = (v.rounds as unknown[])[i];
    if (!isObj(r) || typeof r.round !== 'number' || !Number.isInteger(r.round) || typeof r.blind !== 'boolean' || !Array.isArray(r.responses)) {
      fail(`v1 state.rounds[${i}] must be { round: int, blind: boolean, responses: [] }`);
    }
    for (let j = 0; j < (r.responses as unknown[]).length; j++) {
      const x = (r.responses as unknown[])[j];
      if (!isObj(x) || typeof x.participant !== 'string' || !x.participant || typeof x.ok !== 'boolean' ||
          (x.text !== undefined && typeof x.text !== 'string') || (x.error !== undefined && typeof x.error !== 'string')) {
        fail(`v1 state.rounds[${i}].responses[${j}] must be { participant: string, ok: boolean, text?: string, error?: string }`);
      }
      if ((x as Record<string, unknown>).receipt !== undefined) {
        validateReceipt((x as Record<string, unknown>).receipt, `v1 state.rounds[${i}].responses[${j}].receipt`);
      }
    }
  }
  for (let i = 0; i < (v.stages as unknown[]).length; i++) {
    const s = (v.stages as unknown[])[i];
    if (!isObj(s) || typeof s.stage !== 'string' || !STAGE_NAMES.includes(s.stage) ||
        typeof s.status !== 'string' || !STAGE_STATES.includes(s.status) ||
        (s.detail !== undefined && typeof s.detail !== 'string')) {
      fail(`v1 state.stages[${i}] must be { stage: rounds|summarize|verify|decide, status: ok|partial|skipped|failed|unknown, detail?: string }`);
    }
  }
  for (const e of v.parseErrors as unknown[]) {
    if (typeof e !== 'string') fail('v1 state.parseErrors must be string[]');
  }
  if (v.participantLabels !== undefined) {
    if (!isObj(v.participantLabels)) fail('v1 state.participantLabels must be an object');
    const seen = new Set<string>();
    for (const [id, label] of Object.entries(v.participantLabels)) {
      if (!id || typeof label !== 'string' || !label.trim()) {
        fail('v1 state.participantLabels must map a participant id to a non-empty label');
      }
      if (seen.has(label)) fail(`v1 state.participantLabels has duplicate label "${label}"`);
      seen.add(label);
    }
  }
  for (let i = 0; i < (v.degraded as unknown[]).length; i++) {
    const d = (v.degraded as unknown[])[i];
    if (!isObj(d) || typeof d.id !== 'string' || !d.id ||
        (d.reason !== undefined && typeof d.reason !== 'string') || (d.detail !== undefined && typeof d.detail !== 'string')) {
      fail(`v1 state.degraded[${i}] must be { id: string, reason?: string, detail?: string }`);
    }
  }
  if (typeof v.summaryStatus !== 'string' || !STAGE_STATES.includes(v.summaryStatus as string)) {
    fail('v1 state.summaryStatus must be ok|partial|skipped|failed|unknown');
  }
  if (v.verification !== null) {
    const ver = v.verification as Record<string, unknown>;
    if (typeof ver.status !== 'string' || !['passed', 'failed', 'skipped', 'unknown'].includes(ver.status) ||
        typeof ver.verifier !== 'string' || !Array.isArray(ver.issues) ||
        (ver.issues as unknown[]).some((x) => typeof x !== 'string') ||
        typeof ver.verifiedConclusion !== 'string' || typeof ver.rawText !== 'string' ||
        (ver.correctedSummary !== undefined && typeof ver.correctedSummary !== 'string')) {
      fail('v1 state.verification must be { status: passed|failed|skipped|unknown, verifier: string, issues: string[], verifiedConclusion: string, rawText: string, correctedSummary?: string }');
    }
  }
  if (phase !== 'preflight' && !phase.startsWith('round:') && phase !== 'summarize' && phase !== 'verify') {
    fail(`v1 checkpoint phase "${phase}" is not a valid boundary`);
  }
  const expectedRounds = phase === 'preflight' ? 0 : phase.startsWith('round:') ? Number(phase.slice('round:'.length)) : maxRounds;
  if (!Number.isInteger(expectedRounds) || expectedRounds > maxRounds) fail(`v1 checkpoint phase "${phase}" is not a valid boundary`);
  if (phase.startsWith('round:') && expectedRounds < 1) fail(`v1 checkpoint phase "${phase}" is not a valid boundary`);
  if ((v.rounds as unknown[]).length !== expectedRounds) fail(`v1 state.rounds length must be ${expectedRounds} for phase "${phase}"`);
  if (phase === 'verify' && v.verification === null) fail('v1 state.verification must be set for phase "verify"');
  if (phase !== 'verify' && v.verification !== null) fail(`v1 state.verification must be null before phase "verify" (phase "${phase}")`);
  if ((phase === 'summarize' || phase === 'verify') && !['ok', 'partial', 'failed'].includes(v.summaryStatus as string)) {
    fail(`v1 state.summaryStatus must be ok|partial|failed for phase "${phase}"`);
  }
  return v as unknown as V1CheckpointState;
}

/** v2 phase names in order; a checkpoint phase is one of these (shared with the v2 engine's skip logic). */
export const V2_PHASE_ORDER = ['phase1', 'phase2', 'phase3', 'phase4', 'phase5', 'phase6'];

/**
 * Call-class universe for v2 checkpoint validation. MUST match
 * CALL_CLASSES in consensus/metering.ts (a test pins them equal);
 * kept as a local list here so this module never runtime-imports the
 * consensus metering module (metering -> scheduler -> stores ->
 * checkpoint would be an import cycle).
 */
export const V2_CALL_CLASSES = [
  'phase1', 'phase2', 'tiebreak', 'gray',
  'advocate', 'critic', 'fix4', 'fixReview4', 'substitute',
  'select', 'authorize', 'riskDisposition',
  'confirm', 'revise6', 'revise6Review',
];

function reqNum(v: unknown, field: string, min: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min) fail(`${field} must be a finite number >= ${min}`);
  return v;
}

function reqStringArray(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) fail(`${field} must be string[]`);
  return v as string[];
}

function validateDegraded(v: unknown, field: string): { id: string; reason?: string; detail?: string }[] {
  if (!Array.isArray(v)) fail(`${field} must be an array`);
  for (let i = 0; i < v.length; i++) {
    const d = v[i];
    if (!isObj(d) || typeof d.id !== 'string' || !d.id ||
        (d.reason !== undefined && typeof d.reason !== 'string') || (d.detail !== undefined && typeof d.detail !== 'string')) {
      fail(`${field}[${i}] must be { id: string, reason?: string, detail?: string }`);
    }
  }
  return v as { id: string; reason?: string; detail?: string }[];
}

function validateRiskRecord(v: unknown, field: string): void {
  if (!isObj(v)) fail(`${field} must be an object`);
  reqString(v.source_risk_id, `${field}.source_risk_id`);
  reqString(v.risk_key, `${field}.risk_key`);
  reqString(v.text, `${field}.text`);
  if (!['blocker', 'major', 'minor'].includes(v.severity as string)) fail(`${field}.severity must be blocker|major|minor`);
  if (!['open', 'mitigated', 'accepted', 'rejected'].includes(v.status as string)) fail(`${field}.status must be open|mitigated|accepted|rejected`);
  reqString(v.origin, `${field}.origin`);
  for (const f of ['handling', 'handling_draft_hash', 'review_draft_hash', 'decision_draft_hash', 'decision_reason', 'actor', 'decided_by']) {
    if (v[f] !== undefined && typeof v[f] !== 'string') fail(`${field}.${f} must be a string`);
  }
  if (v.linked_actions !== undefined) reqStringArray(v.linked_actions, `${field}.linked_actions`);
}

function validateRiskList(v: unknown, field: string): void {
  if (!Array.isArray(v)) fail(`${field} must be an array`);
  v.forEach((r, i) => validateRiskRecord(r, `${field}[${i}]`));
}

function validateActionItem(v: unknown, field: string): void {
  if (!isObj(v)) fail(`${field} must be an object`);
  reqString(v.id, `${field}.id`);
  reqString(v.text, `${field}.text`);
  reqString(v.owner, `${field}.owner`);
  reqStringArray(v.risk_refs, `${field}.risk_refs`);
  if (v.verification !== undefined && (typeof v.verification !== 'string' || !(v.verification as string).trim())) {
    fail(`${field}.verification must be a non-empty string when present`);
  }
}

function validateActionList(v: unknown, field: string, nonEmpty: boolean): void {
  if (!Array.isArray(v) || (nonEmpty && v.length === 0)) fail(`${field} must be a ${nonEmpty ? 'non-empty ' : ''}array`);
  v.forEach((a, i) => validateActionItem(a, `${field}[${i}]`));
}

function validateDissent(v: unknown, field: string): void {
  if (!isObj(v)) fail(`${field} must be an object`);
  reqString(v.direction_id, `${field}.direction_id`);
  if (typeof v.strongest_argument_ref !== 'string') fail(`${field}.strongest_argument_ref must be a string`);
  if (typeof v.rejected_because !== 'string') fail(`${field}.rejected_because must be a string`);
}

function validateProposalData(v: unknown, field: string): void {
  if (!isObj(v)) fail(`${field} must be an object`);
  for (const f of ['direction', 'proposal', 'goal', 'summary']) reqString(v[f], `${field}.${f}`);
  for (const f of ['constraints', 'key_actions', 'numeric_conditions']) reqStringArray(v[f], `${field}.${f}`);
  if (typeof v.applies_when !== 'string' || typeof v.not_applies_when !== 'string') fail(`${field}.applies_when/not_applies_when must be strings`);
  if (!['high', 'medium', 'low'].includes(v.confidence as string)) fail(`${field}.confidence must be high|medium|low`);
  if (!Array.isArray(v.key_risks)) fail(`${field}.key_risks must be an array`);
  for (let i = 0; i < (v.key_risks as unknown[]).length; i++) {
    const r = (v.key_risks as unknown[])[i];
    if (!isObj(r) || typeof r.text !== 'string' || !r.text || !['blocker', 'major', 'minor'].includes(r.severity as string)) {
      fail(`${field}.key_risks[${i}] must be { text: string, severity: blocker|major|minor }`);
    }
  }
}

function validateConsensusV2Frozen(v: unknown): Required<ConsensusV2Config> {
  if (!isObj(v)) fail('v2 state.consensus_v2 must be an object');
  for (const f of ['k_top', 'K_select', 'quorum_min', 'dedup_tau_auto', 'dedup_tau_low', 'refine_rounds',
    'confirm_revote_max', 'confirm_window_ms', 'max_pairs', 'budget_cap_tokens']) {
    reqNum(v[f], `v2 state.consensus_v2.${f}`, 0);
  }
  for (const f of ['dedup_strict', 'require_peer_review', 'gray_zone_batch']) {
    if (typeof v[f] !== 'boolean') fail(`v2 state.consensus_v2.${f} must be a boolean`);
  }
  if (typeof v.dedup_model !== 'string') fail('v2 state.consensus_v2.dedup_model must be a string');
  if (v.risk_accept_authority !== 'decider' && v.risk_accept_authority !== 'user') {
    fail('v2 state.consensus_v2.risk_accept_authority must be decider|user');
  }
  if (v.weights !== 'equal') fail('v2 state.consensus_v2.weights must be "equal"');
  return v as unknown as Required<ConsensusV2Config>;
}

/** Validate the v2 engine state inside a checkpoint (shape + phase consistency + cross-references). */
export function validateV2CheckpointState(v: unknown, phase: string): V2CheckpointState {
  if (!isObj(v)) fail('v2 state must be an object');
  const phaseIdx = V2_PHASE_ORDER.indexOf(phase);
  // Uniqueness-validated catalog index (built in the phase>=2 branch,
  // reused by the phase6 terminal recompute so validator and execution
  // can never read different records for the same direction id).
  let catalogById: Map<string, Record<string, unknown>> | undefined;
  if (phaseIdx < 0) fail(`v2 checkpoint phase "${phase}" is not a valid boundary (expected one of ${V2_PHASE_ORDER.join(', ')})`);

  // ---- base fields (every v2 checkpoint) ----
  reqString(v.startedAt, 'v2 state.startedAt');
  reqString(v.runId, 'v2 state.runId');
  if (!isObj(v.admission)) fail('v2 state.admission must be an object');
  reqNum((v.admission as Record<string, unknown>).upper, 'v2 state.admission.upper', 0);
  reqNum((v.admission as Record<string, unknown>).nominal, 'v2 state.admission.nominal', 0);
  if (!Array.isArray(v.phases)) fail('v2 state.phases must be an array');
  // phases[] must be exactly phase1..phaseK in order (a failed phase
  // ends the run and never checkpoints), optionally ending with a
  // single final_validation entry on phase6 checkpoints.
  const phaseNames = (v.phases as unknown[]).map((p) => {
    if (!isObj(p) || typeof p.phase !== 'string' || !['ok', 'partial'].includes(p.status as string) ||
        (p.detail !== undefined && typeof p.detail !== 'string')) {
      fail('v2 state.phases entries must be { phase: string, status: ok|partial, detail?: string }');
    }
    return p.phase;
  });
  const expected = V2_PHASE_ORDER.slice(0, phaseIdx + 1);
  const trailingFinal = phaseNames[phaseNames.length - 1] === 'final_validation' ? 1 : 0;
  const core = trailingFinal ? phaseNames.slice(0, -1) : phaseNames;
  if (trailingFinal && phase !== 'phase6') fail('v2 state.phases must not contain final_validation before phase6');
  // A phase6 checkpoint is emitted only after final_validation, so the
  // marker is mandatory there (not merely permitted) and must be ok.
  if (phase === 'phase6' && trailingFinal !== 1) fail('v2 state.phases must end with final_validation for phase "phase6" (the checkpoint is emitted only after final validation)');
  if (trailingFinal) {
    const last = (v.phases as Record<string, unknown>[])[(v.phases as unknown[]).length - 1];
    if (last.status !== 'ok') fail('v2 state.phases final_validation must have status ok');
  }
  if (core.length !== expected.length || core.some((n, i) => n !== expected[i])) {
    fail(`v2 state.phases must be exactly [${expected.join(', ')}] for phase "${phase}"`);
  }
  if (!Array.isArray(v.parseErrors) || v.parseErrors.some((e) => typeof e !== 'string')) fail('v2 state.parseErrors must be string[]');
  validateDegraded(v.degraded, 'v2 state.degraded');
  const frozenE = reqStringArray(v.frozenE, 'v2 state.frozenE');
  if (frozenE.length === 0) fail('v2 state.frozenE must be non-empty');
  const c2 = validateConsensusV2Frozen(v.consensus_v2);
  if (!isObj(v.calls)) fail('v2 state.calls must be an object');
  for (const [cls, n] of Object.entries(v.calls as Record<string, unknown>)) {
    if (!V2_CALL_CLASSES.includes(cls)) fail(`v2 state.calls has unknown call class "${cls}"`);
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) fail(`v2 state.calls["${cls}"] must be a non-negative integer`);
  }
  if (!isObj(v.tokens)) fail('v2 state.tokens must be an object');
  reqNum((v.tokens as Record<string, unknown>).consumed, 'v2 state.tokens.consumed', 0);
  reqNum((v.tokens as Record<string, unknown>).bound, 'v2 state.tokens.bound', 0);
  if ((v.tokens as Record<string, unknown>).consumed as number > c2.budget_cap_tokens ||
      (v.tokens as Record<string, unknown>).bound as number > c2.budget_cap_tokens) {
    fail('v2 state.tokens must not exceed consensus_v2.budget_cap_tokens (admission would have blocked such a run)');
  }
  if (!Array.isArray(v.usage)) fail('v2 state.usage must be an array');
  for (let i = 0; i < (v.usage as unknown[]).length; i++) {
    const u = (v.usage as unknown[])[i];
    if (!isObj(u) || typeof u.cls !== 'string' || !V2_CALL_CLASSES.includes(u.cls) ||
        typeof u.provider !== 'string' || !u.provider ||
        typeof u.inputTokens !== 'number' || typeof u.outputTokens !== 'number' ||
        typeof u.reserved !== 'number' || typeof u.settled !== 'number' || typeof u.ok !== 'boolean') {
      fail(`v2 state.usage[${i}] must be { cls: call class, provider: string, inputTokens/outputTokens/reserved/settled: number, ok: boolean }`);
    }
    // S1 receipt fields: optional (old records), but present ones must be well-formed.
    const uu = u as Record<string, unknown>;
    if (uu.attemptId !== undefined && (typeof uu.attemptId !== 'string' || !uu.attemptId)) fail(`v2 state.usage[${i}].attemptId must be a non-empty string when present`);
    if (uu.connectionRef !== undefined && typeof uu.connectionRef !== 'string') fail(`v2 state.usage[${i}].connectionRef must be a string when present`);
    if (uu.requestedModel !== undefined && (typeof uu.requestedModel !== 'string' || !uu.requestedModel)) fail(`v2 state.usage[${i}].requestedModel must be a non-empty string when present`);
    if (uu.reportedModel !== undefined && !(uu.reportedModel === null || (typeof uu.reportedModel === 'string' && uu.reportedModel))) fail(`v2 state.usage[${i}].reportedModel must be a non-empty string or null when present`);
    for (const k of ['reportedInputTokens', 'reportedOutputTokens', 'reportedCachedTokens', 'reportedReasoningTokens']) {
      if (uu[k] !== undefined && !validUsageNumber(uu[k])) fail(`v2 state.usage[${i}].${k} must be a finite number >= 0 when present`);
    }
    if (uu.usageSource !== undefined && uu.usageSource !== 'reported' && uu.usageSource !== 'mixed' && uu.usageSource !== 'estimated' && uu.usageSource !== 'unknown') fail(`v2 state.usage[${i}].usageSource must be reported|mixed|estimated|unknown when present`);
    if (uu.gatewayVisibility !== undefined && uu.gatewayVisibility !== 'direct' && uu.gatewayVisibility !== 'gateway' && uu.gatewayVisibility !== 'unknown') fail(`v2 state.usage[${i}].gatewayVisibility must be direct|gateway|unknown when present`);
    if (uu.responseId !== undefined && typeof uu.responseId !== 'string') fail(`v2 state.usage[${i}].responseId must be a string when present`);
    if (uu.upstreamReported !== undefined && typeof uu.upstreamReported !== 'boolean') fail(`v2 state.usage[${i}].upstreamReported must be a boolean when present`);
    validateGatewayReported(uu.gatewayReported, `v2 state.usage[${i}]`);
    validateHops(uu.hops, `v2 state.usage[${i}]`);
  }
  validateRiskList(v.risks, 'v2 state.risks');
  validateRiskList(v.pendingRisks, 'v2 state.pendingRisks');
  if (!Array.isArray(v.finalGaps)) fail('v2 state.finalGaps must be an array');
  for (let i = 0; i < (v.finalGaps as unknown[]).length; i++) {
    const g = (v.finalGaps as unknown[])[i];
    if (!isObj(g) || typeof g.id !== 'string' || typeof g.question !== 'string' || typeof g.why_needed !== 'string' ||
        (g.suggested_source !== undefined && typeof g.suggested_source !== 'string')) {
      fail(`v2 state.finalGaps[${i}] must be { id: string, question: string, why_needed: string, suggested_source?: string }`);
    }
  }
  if (typeof v.finalGapsBlock !== 'boolean') fail('v2 state.finalGapsBlock must be a boolean');

  // ---- no products from phases beyond the boundary ----
  // The restore path used to consume products by field presence: a
  // phase1 checkpoint carrying a stray directions:[] passed validation
  // and then crashed on candidateCatalog.map before any guard ran.
  // Reject them here, so restore can rely on phase conditions alone.
  const FUTURE_FIELDS: [string, number][] = [
    ['validBallots', 1], ['ranked', 1], ['selected', 1], ['K_eff', 1],
    ['directions', 2], ['candidateCatalog', 2], ['dirIndex', 2], ['grayPairsUsed', 2],
    ['refined', 3], ['directionBlocked', 3], ['viable', 3],
    ['selectedDirectionId', 4], ['decisionRationale', 4], ['finalPkg', 4],
    ['dissentItems', 4], ['mergedIds', 4], ['snapshot', 4], ['material_hash', 4], ['materialVersion', 4],
    ['confirmRound', 5], ['revotesUsed', 5], ['finalA', 5], ['respondents', 5],
    ['accepts', 5], ['confirmVotes', 5], ['level', 5], ['authorized', 5],
  ];
  for (const [field, minIdx] of FUTURE_FIELDS) {
    if (phaseIdx < minIdx && (v as Record<string, unknown>)[field] !== undefined) {
      fail(`v2 state.${field} must not appear before phase "${V2_PHASE_ORDER[minIdx]}" (checkpoint boundary is "${phase}")`);
    }
  }

  // ---- cumulative phase products ----
  // Phase 1: proposals; frozenE must be exactly the proposal authors in order.
  const proposalIds = new Set<string>();
  if (phaseIdx >= 0) {
    if (!Array.isArray(v.proposals) || v.proposals.length === 0) fail('v2 state.proposals must be a non-empty array for phase "phase1" and later');
    for (let i = 0; i < (v.proposals as unknown[]).length; i++) {
      const p = (v.proposals as unknown[])[i];
      if (!isObj(p)) fail(`v2 state.proposals[${i}] must be an object`);
      reqString(p.proposal_id, `v2 state.proposals[${i}].proposal_id`);
      reqString(p.author, `v2 state.proposals[${i}].author`);
      validateProposalData(p.data, `v2 state.proposals[${i}].data`);
      validateRiskList(p.risks, `v2 state.proposals[${i}].risks`);
      proposalIds.add(p.proposal_id as string);
    }
    const authors = (v.proposals as Record<string, unknown>[]).map((p) => p.author);
    if (authors.length !== frozenE.length || authors.some((a, i) => a !== frozenE[i])) {
      fail('v2 state.frozenE must equal the proposal authors in proposal order');
    }
    // Proposal risks must resolve 1:1 to global risk records: phase 1
    // pushes the same objects into both, so any divergence (or orphan)
    // is corruption, not a legitimate state. Without this, a checkpoint
    // with emptied global risks would pass validation and the restore
    // re-link would silently drop the proposal risks from later
    // processing (dirRisks reads the global table only).
    const globalById = new Map<string, unknown>();
    for (const r of v.risks as unknown[]) {
      const id = (r as Record<string, unknown>).source_risk_id as string;
      if (globalById.has(id)) fail(`v2 state.risks has duplicate source_risk_id "${id}"`);
      globalById.set(id, r);
    }
    const seenProposalRiskIds = new Set<string>();
    for (const p of v.proposals as Record<string, unknown>[]) {
      for (const r of p.risks as unknown[]) {
        const id = (r as Record<string, unknown>).source_risk_id as string;
        if (seenProposalRiskIds.has(id)) fail(`v2 state.proposals have duplicate risk "${id}"`);
        seenProposalRiskIds.add(id);
        const g = globalById.get(id);
        if (g === undefined) fail(`v2 state.proposals risk "${id}" has no matching global risk record`);
        if (canonicalize(g) !== canonicalize(r)) fail(`v2 state.proposals risk "${id}" differs from its global risk record`);
      }
    }
  }
  const directionIds = new Set<string>();
  const checkCandidate = (c: unknown, field: string): void => {
    if (!isObj(c) || typeof c.proposalId !== 'string' || !proposalIds.has(c.proposalId) ||
        typeof c.top1 !== 'number' || typeof c.score !== 'number' ||
        typeof c.rank !== 'number' || !Number.isInteger(c.rank) || (c.rank as number) < 1) {
      fail(`${field} must be { proposalId: known proposal, top1: number, score: number, rank: int >= 1 }`);
    }
  };
  if (phaseIdx >= 1) {
    if (!Array.isArray(v.validBallots)) fail('v2 state.validBallots must be an array for phase "phase2" and later');
    const voters = new Set<string>();
    for (let i = 0; i < (v.validBallots as unknown[]).length; i++) {
      const b = (v.validBallots as unknown[])[i];
      if (!isObj(b) || typeof b.voter !== 'string' || !frozenE.includes(b.voter)) fail(`v2 state.validBallots[${i}].voter must be a frozen voter`);
      if (voters.has(b.voter as string)) fail('v2 state.validBallots voters must be unique (one ballot per proposal author)');
      voters.add(b.voter as string);
      if (!Array.isArray(b.rankedIds) || b.rankedIds.some((id) => typeof id !== 'string' || !proposalIds.has(id))) {
        fail(`v2 state.validBallots[${i}].rankedIds must be known proposal ids`);
      }
      if (!isObj(b.scoresById) || Object.entries(b.scoresById).some(([id, s]) => !proposalIds.has(id) || typeof s !== 'number')) {
        fail(`v2 state.validBallots[${i}].scoresById must map known proposal ids to numbers`);
      }
      if (!isObj(b.reasonsById) || Object.entries(b.reasonsById).some(([id, s]) => !proposalIds.has(id) || typeof s !== 'string')) {
        fail(`v2 state.validBallots[${i}].reasonsById must map known proposal ids to strings`);
      }
    }
    if (!Array.isArray(v.ranked)) fail('v2 state.ranked must be an array for phase "phase2" and later');
    (v.ranked as unknown[]).forEach((c, i) => checkCandidate(c, `v2 state.ranked[${i}]`));
    if (!Array.isArray(v.selected) || v.selected.length === 0) fail('v2 state.selected must be a non-empty array for phase "phase2" and later');
    const rankedIds = new Set((v.ranked as Record<string, unknown>[]).map((c) => c.proposalId));
    (v.selected as unknown[]).forEach((c, i) => {
      checkCandidate(c, `v2 state.selected[${i}]`);
      if (!rankedIds.has((c as Record<string, unknown>).proposalId as string)) fail(`v2 state.selected[${i}] must come from ranked`);
    });
    if (typeof v.K_eff !== 'number' || !Number.isInteger(v.K_eff) || v.K_eff < 1 || v.K_eff > (v.selected as unknown[]).length) {
      fail('v2 state.K_eff must be an integer within [1, selected.length]');
    }
  }
  const checkDirection = (d: unknown, field: string): void => {
    if (!isObj(d)) fail(`${field} must be an object`);
    reqString(d.direction_id, `${field}.direction_id`);
    if (!Array.isArray(d.members) || d.members.length === 0 || d.members.some((m) => typeof m !== 'string' || !proposalIds.has(m))) {
      fail(`${field}.members must be a non-empty array of known proposal ids`);
    }
    if (typeof d.representative !== 'string' || !(d.members as string[]).includes(d.representative)) {
      fail(`${field}.representative must be one of its members`);
    }
    if (!Array.isArray(d.merged_from) || d.merged_from.some((m) => typeof m !== 'string' || !proposalIds.has(m))) {
      fail(`${field}.merged_from must be known proposal ids`);
    }
    if (!Array.isArray(d.co_authors) || d.co_authors.some((a) => typeof a !== 'string' || !frozenE.includes(a))) {
      fail(`${field}.co_authors must be frozen voters`);
    }
    if (!Array.isArray(d.authorSet) || d.authorSet.some((a) => typeof a !== 'string' || !frozenE.includes(a))) {
      fail(`${field}.authorSet must be frozen voters (serialized Set)`);
    }
    if (typeof d.top1 !== 'number' || typeof d.score !== 'number') fail(`${field}.top1/score must be numbers`);
    directionIds.add(d.direction_id as string);
  };
  if (phaseIdx >= 2) {
    if (!Array.isArray(v.directions) || v.directions.length === 0) fail('v2 state.directions must be a non-empty array for phase "phase3" and later');
    (v.directions as unknown[]).forEach((d, i) => checkDirection(d, `v2 state.directions[${i}]`));
    if (!Array.isArray(v.candidateCatalog) || v.candidateCatalog.length === 0) fail('v2 state.candidateCatalog must be a non-empty array for phase "phase3" and later');
    const dirIdSet = new Set<string>();
    (v.candidateCatalog as unknown[]).forEach((d, i) => {
      checkDirection(d, `v2 state.candidateCatalog[${i}]`);
      const id = (d as Record<string, unknown>).direction_id as string;
      if (dirIdSet.has(id)) fail(`v2 state.candidateCatalog has duplicate direction_id "${id}"`);
      dirIdSet.add(id);
    });
    const directionsIdSet = new Set<string>();
    for (const d of v.directions as Record<string, unknown>[]) {
      const id = d.direction_id as string;
      if (directionsIdSet.has(id)) fail(`v2 state.directions has duplicate direction_id "${id}"`);
      directionsIdSet.add(id);
      if (!dirIdSet.has(id)) fail('v2 state.directions must be a subset of candidateCatalog');
    }
    if (!Array.isArray(v.dirIndex)) fail('v2 state.dirIndex must be an array for phase "phase3" and later');
    for (let i = 0; i < (v.dirIndex as unknown[]).length; i++) {
      const e = (v.dirIndex as unknown[])[i];
      if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || !proposalIds.has(e[0]) ||
          typeof e[1] !== 'string' || !dirIdSet.has(e[1])) {
        fail(`v2 state.dirIndex[${i}] must be [known proposal id, known direction id]`);
      }
    }
    if (typeof v.grayPairsUsed !== 'number' || !Number.isInteger(v.grayPairsUsed) || v.grayPairsUsed < 0) {
      fail('v2 state.grayPairsUsed must be a non-negative integer');
    }
    // Round-2 P2: phase 3 pushes the SAME direction object into both
    // tables, so same-id records must be value-identical. The
    // execution path reads the catalog copy (dirById), so any
    // divergence would let the validator recompute consensus from a
    // different authorSet/top1 than phase 6 actually uses.
    catalogById = new Map((v.candidateCatalog as Record<string, unknown>[]).map((d) => [d.direction_id as string, d]));
    for (const d of v.directions as Record<string, unknown>[]) {
      const c = catalogById.get(d.direction_id as string);
      if (c === undefined) fail(`v2 state.directions entry "${d.direction_id}" has no candidateCatalog record`);
      if (canonicalize(c) !== canonicalize(d)) fail(`v2 state.directions entry "${d.direction_id}" differs from its candidateCatalog record`);
    }
  }
  if (phaseIdx >= 3) {
    if (!Array.isArray(v.refined)) fail('v2 state.refined must be an array for phase "phase4" and later');
    const refinedIds = new Set<string>();
    for (let i = 0; i < (v.refined as unknown[]).length; i++) {
      const e = (v.refined as unknown[])[i];
      if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || !directionIds.has(e[0]) || !isObj(e[1])) {
        fail(`v2 state.refined[${i}] must be [known direction id, { actions, conclusion, peerReview }]`);
      }
      validateActionList((e[1] as Record<string, unknown>).actions, `v2 state.refined[${i}].actions`, true);
      if (typeof (e[1] as Record<string, unknown>).conclusion !== 'string') fail(`v2 state.refined[${i}].conclusion must be a string`);
      if (!['ok', 'failed', 'skipped_unavailable'].includes((e[1] as Record<string, unknown>).peerReview as string)) {
        fail(`v2 state.refined[${i}].peerReview must be ok|failed|skipped_unavailable`);
      }
      refinedIds.add(e[0] as string);
    }
    if (!Array.isArray(v.directionBlocked)) fail('v2 state.directionBlocked must be an array for phase "phase4" and later');
    for (const id of v.directionBlocked as unknown[]) {
      if (typeof id !== 'string' || !directionIds.has(id)) fail('v2 state.directionBlocked must be known direction ids');
      if (refinedIds.has(id)) fail('v2 state.directionBlocked must not intersect refined (a direction is either refined or blocked)');
    }
    if (!Array.isArray(v.viable) || v.viable.length === 0) fail('v2 state.viable must be a non-empty array for phase "phase4" and later');
    for (const id of v.viable as unknown[]) {
      if (typeof id !== 'string' || !directionIds.has(id)) fail('v2 state.viable must be known direction ids');
    }
    // Every non-blocked direction completes refinement exactly once.
    const viableSet = new Set(v.viable as string[]);
    if (viableSet.size !== refinedIds.size || [...viableSet].some((id) => !refinedIds.has(id))) {
      fail('v2 state.viable must equal the refined direction set (every non-blocked direction is refined)');
    }
  }
  if (phaseIdx >= 4) {
    if (typeof v.selectedDirectionId !== 'string' || !directionIds.has(v.selectedDirectionId)) {
      fail('v2 state.selectedDirectionId must be a known direction id for phase "phase5" and later');
    }
    if (!(v.viable as string[]).includes(v.selectedDirectionId as string)) {
      fail('v2 state.selectedDirectionId must be one of the viable directions');
    }
    reqString(v.decisionRationale, 'v2 state.decisionRationale');
    if (!isObj(v.finalPkg)) fail('v2 state.finalPkg must be an object for phase "phase5" and later');
    if (typeof (v.finalPkg as Record<string, unknown>).conclusion !== 'string') fail('v2 state.finalPkg.conclusion must be a string');
    validateActionList((v.finalPkg as Record<string, unknown>).actions, 'v2 state.finalPkg.actions', true);
    if (!['high', 'medium', 'low'].includes((v.finalPkg as Record<string, unknown>).confidence as string)) {
      fail('v2 state.finalPkg.confidence must be high|medium|low');
    }
    if (!Array.isArray(v.dissentItems)) fail('v2 state.dissentItems must be an array for phase "phase5" and later');
    (v.dissentItems as unknown[]).forEach((d, i) => {
      validateDissent(d, `v2 state.dissentItems[${i}]`);
      if (!directionIds.has((d as Record<string, unknown>).direction_id as string)) fail(`v2 state.dissentItems[${i}].direction_id must be a known direction`);
    });
    if (!Array.isArray(v.mergedIds) || v.mergedIds.some((m) => typeof m !== 'string' || !proposalIds.has(m))) {
      fail('v2 state.mergedIds must be known proposal ids');
    }
    if (!isObj(v.snapshot)) fail('v2 state.snapshot must be an object for phase "phase5" and later');
    const snap = v.snapshot as Record<string, unknown>;
    if (typeof snap.version !== 'number' || !Number.isInteger(snap.version) || (snap.version as number) < 1) {
      fail('v2 state.snapshot.version must be an integer >= 1');
    }
    if (snap.selected_direction_id !== v.selectedDirectionId) fail('v2 state.snapshot.selected_direction_id must equal selectedDirectionId');
    if (typeof snap.conclusion !== 'string') fail('v2 state.snapshot.conclusion must be a string');
    validateActionList(snap.action_items, 'v2 state.snapshot.action_items', true);
    if (!isObj(snap.key_constraints) || typeof (snap.key_constraints as Record<string, unknown>).goal !== 'string' ||
        !Array.isArray((snap.key_constraints as Record<string, unknown>).constraints) ||
        !Array.isArray((snap.key_constraints as Record<string, unknown>).numeric_conditions)) {
      fail('v2 state.snapshot.key_constraints must be { goal: string, constraints: string[], numeric_conditions: string[] }');
    }
    validateRiskList(snap.risks, 'v2 state.snapshot.risks');
    if (!Array.isArray(snap.dissent)) fail('v2 state.snapshot.dissent must be an array');
    (snap.dissent as unknown[]).forEach((d, i) => validateDissent(d, `v2 state.snapshot.dissent[${i}]`));
    if (typeof v.material_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(v.material_hash)) {
      fail('v2 state.material_hash must be "sha256:<64 hex>"');
    }
    if (typeof v.materialVersion !== 'number' || !Number.isInteger(v.materialVersion) || v.materialVersion < 1 ||
        v.materialVersion !== snap.version) {
      fail('v2 state.materialVersion must be an integer >= 1 equal to snapshot.version');
    }
    if (!(v.directions as Record<string, unknown>[]).some((d) => d.direction_id === v.selectedDirectionId)) {
      fail('v2 state.selectedDirectionId must be one of the directions (not only viable)');
    }
    // The snapshot is the confirmed material: its hash must recompute,
    // and the package + dissent carried into assembly must equal the
    // snapshot's copies — otherwise a tampered package could ride the
    // original confirmation hash into the result.
    if (materialHash(v.materialVersion as number, v.snapshot) !== v.material_hash) {
      fail('v2 state.material_hash must equal materialHash(materialVersion, snapshot)');
    }
    if (snap.conclusion !== (v.finalPkg as Record<string, unknown>).conclusion) {
      fail('v2 state.snapshot.conclusion must equal finalPkg.conclusion');
    }
    if (canonicalize(snap.action_items) !== canonicalize((v.finalPkg as Record<string, unknown>).actions)) {
      fail('v2 state.snapshot.action_items must equal finalPkg.actions');
    }
    if (canonicalize(snap.dissent) !== canonicalize(v.dissentItems)) {
      fail('v2 state.snapshot.dissent must equal dissentItems');
    }
  }
  if (phaseIdx >= 5) {
    if (typeof v.confirmRound !== 'number' || !Number.isInteger(v.confirmRound) || v.confirmRound < 1) {
      fail('v2 state.confirmRound must be an integer >= 1');
    }
    if (typeof v.revotesUsed !== 'number' || !Number.isInteger(v.revotesUsed) || (v.revotesUsed as number) < 0) {
      fail('v2 state.revotesUsed must be a non-negative integer');
    }
    if ((v.revotesUsed as number) > c2.confirm_revote_max) {
      fail('v2 state.revotesUsed must not exceed consensus_v2.confirm_revote_max');
    }
    if (typeof v.finalA !== 'number' || !Number.isInteger(v.finalA) || v.finalA < 0) {
      fail('v2 state.finalA must be a non-negative integer');
    }
    if (typeof v.respondents !== 'number' || !Number.isInteger(v.respondents) || v.respondents < 1) {
      fail('v2 state.respondents must be an integer >= 1');
    }
    if (!Array.isArray(v.accepts) || v.accepts.some((a) => typeof a !== 'string' || !frozenE.includes(a))) {
      fail('v2 state.accepts must be frozen voters');
    }
    if ((v.accepts as string[]).length !== v.finalA) fail('v2 state.finalA must equal accepts.length');
    if ((v.accepts as string[]).length > (v.respondents as number)) fail('v2 state.accepts must not exceed respondents');
    if ((v.respondents as number) > frozenE.length) fail('v2 state.respondents must not exceed frozenE.length');
    if (v.confirmVotes !== undefined) {
      if (!Array.isArray(v.confirmVotes)) fail('v2 state.confirmVotes must be an array');
      const seenVoters = new Set<string>();
      for (let i = 0; i < (v.confirmVotes as unknown[]).length; i++) {
        const vote = (v.confirmVotes as unknown[])[i];
        const reason = isObj(vote) && typeof vote.reason === 'string' ? vote.reason : '';
        if (!isObj(vote) || typeof vote.voter !== 'string' || !frozenE.includes(vote.voter) ||
            (vote.vote !== 'accept' && vote.vote !== 'reject' && vote.vote !== 'abstain') ||
            (vote.submitted_vote !== 'accept' && vote.submitted_vote !== 'reject' && vote.submitted_vote !== 'abstain') ||
            !reason.trim() || [...reason].length > 100 || typeof vote.gaps_block_conclusion !== 'boolean') {
          fail(`v2 state.confirmVotes[${i}] must be { voter, vote, submitted_vote, reason (1–100 chars), gaps_block_conclusion }`);
        }
        if (seenVoters.has(vote.voter)) fail(`v2 state.confirmVotes has duplicate voter "${vote.voter}"`);
        seenVoters.add(vote.voter);
      }
    }
    if (!['unanimous', 'supermajority', 'plurality_decider'].includes(v.level as string)) {
      fail('v2 state.level must be unanimous|supermajority|plurality_decider (a null level never reaches final_validation)');
    }
    if (!('authorized' in (v as Record<string, unknown>)) ||
        !(['authorize', 'refuse', 'undecidable', null].includes(v.authorized as string | null))) {
      fail('v2 state.authorized must be present as authorize|refuse|undecidable|null for phase "phase6"');
    }
    // Terminal consistency, mirroring the fresh path's final validation
    // (which a phase6 resume skips): the outcome must be derivable
    // from the frozen roster, the selected direction's authors, and
    // the vote counts — not merely well-typed.
    const accepts = v.accepts as string[];
    if (new Set(accepts).size !== accepts.length) fail('v2 state.accepts must be unique');
    if (v.authorized === 'refuse' || v.authorized === 'undecidable') {
      fail('v2 state.authorized must be null or "authorize" for phase "phase6" (refuse/undecidable end the run before final_validation)');
    }
    // The execution path reads the catalog copy (dirById), so the
    // recompute reuses the uniqueness-validated catalog index — never
    // a fresh find over a possibly duplicated table.
    const selDir = catalogById?.get(v.selectedDirectionId as string);
    if (selDir === undefined) fail('v2 state.selectedDirectionId must be one of the candidateCatalog entries');
    const independentSupport = accepts.some((a) => !(selDir.authorSet as string[]).includes(a));
    const recomputed = computeConsensusLevel({
      acceptWeight: v.finalA as number,
      frozenWeight: frozenE.length,
      independentSupport,
      deciderAuthorized: v.authorized === 'authorize',
    });
    if (recomputed !== v.level) {
      fail(`v2 state.level must equal the recomputed consensus level (${recomputed ?? 'null'}) from finalA/frozenE/independent support/authorization`);
    }
    // Snapshot-scoped terminal invariants (fresh final validation):
    // no open blockers, mitigated risks carry current handling
    // evidence, action risk_refs resolve, dissent covers required ids.
    const snap6 = v.snapshot as Record<string, unknown>;
    const snapRiskList = snap6.risks as Record<string, unknown>[];
    const draftHash = sha256Hex(canonicalize(snap6.action_items));
    const snapActionIds = new Set((snap6.action_items as Record<string, unknown>[]).map((a) => a.id as string));
    const snapRiskIds = new Set(snapRiskList.map((r) => r.source_risk_id as string));
    for (const r of snapRiskList) {
      if (r.status === 'open' && r.severity === 'blocker') {
        fail(`v2 state.snapshot.risks must not contain open blockers at phase6 (${r.source_risk_id})`);
      }
      if (r.status === 'mitigated') {
        const linked = (r.linked_actions as string[] | undefined) ?? [];
        if (typeof r.handling !== 'string' || !r.handling.trim() ||
            r.handling_draft_hash !== draftHash || r.review_draft_hash !== draftHash ||
            !linked.every((id) => snapActionIds.has(id))) {
          fail(`v2 state.snapshot.risks mitigated risk ${r.source_risk_id} must carry current handling evidence`);
        }
      }
    }
    for (const a of snap6.action_items as Record<string, unknown>[]) {
      for (const ref of (a.risk_refs as string[] | undefined) ?? []) {
        if (!snapRiskIds.has(ref)) fail(`v2 state.snapshot.action_items risk_ref "${ref}" must resolve to a snapshot risk`);
      }
    }
    {
      const winnerTop1 = selDir.top1 as number;
      const filteredTop1 = new Map<string, number>();
      for (const d of v.candidateCatalog as Record<string, unknown>[]) {
        if (d.direction_id !== v.selectedDirectionId) filteredTop1.set(d.direction_id as string, d.top1 as number);
      }
      const need = new Set(requiredDissentIds({
        filteredTop1,
        winnerTop1,
        finalRejected: (v.viable as string[]).length > 1
          ? (v.viable as string[]).filter((id) => id !== v.selectedDirectionId)
          : [],
        mergedIds: new Set(v.mergedIds as string[]),
      }));
      const got = new Set((v.dissentItems as Record<string, unknown>[]).map((d) => d.direction_id as string));
      for (const id of need) {
        if (!got.has(id)) fail(`v2 state.dissentItems is missing required dissent for direction "${id}"`);
      }
    }
  }
  return v as unknown as V2CheckpointState;
}

/** Validate an unknown value as a Checkpoint; throws with a precise reason. Never accepts secrets. */
/**
 * Old-scheme role-call key → new-scheme `role:...` key (round-5 item P1).
 * Participant keys (`phase1:<id>`, `phase2:<id>`, `phase6:<id>:r<n>`)
 * are never renamed. Exception: `phase2:tiebreak` is a BALLOT key when
 * a deliberator is literally named `tiebreak` (the ballot key never
 * changed) — it migrates to the role key only when no such deliberator
 * exists. Unknown keys pass through unchanged.
 */
export function migrateRoleKey(key: string, deliberators: readonly string[]): string {
  if (key === 'phase2:tiebreak') return deliberators.includes('tiebreak') ? key : 'role:phase2:tiebreak';
  // Round-6 item P1: the round-5 build used 'phase2:tiebreak:decider'
  // as the role key — checkpoints written by that build carry it.
  // Same ballot exception: a deliberator literally named
  // 'tiebreak:decider' keeps its ballot key.
  if (key === 'phase2:tiebreak:decider') return deliberators.includes('tiebreak:decider') ? key : 'role:phase2:tiebreak';
  if (key === 'phase3:gray' || key === 'phase5:decider' || key === 'phase5:riskDisposition'
    || key === 'phase6:revise' || key === 'phase6:review' || key === 'phase6:authorize') return `role:${key}`;
  if (key.startsWith('phase4:') && /:(advocate|critic|fix|fixReview|riskDisposition)$/.test(key)) return `role:${key}`;
  return key;
}

function migrateRoleKeys(pending: PendingStage, deliberators: readonly string[]): void {
  // New-scheme keys win regardless of insertion order: copy them first,
  // then migrate old keys only into vacant slots.
  if (pending.responses !== undefined) {
    const migrated: Record<string, PendingRoundResponse> = {};
    for (const [k, r] of Object.entries(pending.responses)) {
      if (k.startsWith('role:')) migrated[k] = r;
    }
    for (const [k, r] of Object.entries(pending.responses)) {
      if (k.startsWith('role:')) continue;
      const nk = migrateRoleKey(k, deliberators);
      if (nk === k) migrated[k] = r;
      else if (!(nk in migrated)) migrated[nk] = r;
    }
    pending.responses = migrated;
  }
  if (pending.callDocs !== undefined) {
    const migrated: Record<string, PendingCallDocs> = {};
    for (const [k, e] of Object.entries(pending.callDocs)) {
      if (k.startsWith('role:')) migrated[k] = e;
    }
    for (const [k, e] of Object.entries(pending.callDocs)) {
      if (k.startsWith('role:')) continue;
      const nk = migrateRoleKey(k, deliberators);
      if (nk === k) migrated[k] = e;
      else if (!(nk in migrated)) migrated[nk] = e;
    }
    pending.callDocs = migrated;
  }
}

export function validateCheckpoint(v: unknown): Checkpoint {
  if (!isObj(v)) fail('top level must be an object');
  if (v.schema_version !== 1) fail(`unsupported schema_version ${JSON.stringify(v.schema_version)} (this build supports 1)`);
  if (v.protocol !== 'v1' && v.protocol !== 'v2') fail('protocol must be "v1" or "v2"');
  const protocol = v.protocol;
  // Shared envelope (both protocols). State is validated per protocol
  // below — a corrupt checkpoints.json must fail the startup gate,
  // not only fail when someone tries to resume it (v1 P2-1 lesson).
  const base = {
    schema_version: 1 as const,
    job_id: reqString(v.job_id, 'job_id'),
    phase: reqString(v.phase, 'phase'),
    state: v.state,
    calls_made: reqInt(v.calls_made, 'calls_made', 0),
    topic: reqString(v.topic, 'topic'),
    updated_at: reqString(v.updated_at, 'updated_at'),
    security_failed: v.security_failed === undefined
      ? undefined
      : (typeof v.security_failed === 'boolean' ? v.security_failed : fail('security_failed must be a boolean')),
  };
  if (!isObj(v.roles)) fail('roles must be an object');
  if (!Array.isArray(v.roles.deliberators) || v.roles.deliberators.some((d) => typeof d !== 'string')) fail('roles.deliberators must be string[]');
  const decider = reqString(v.roles.decider, 'roles.decider');
  const pending = v.pending !== undefined ? validatePending(v.pending) : undefined;
  const runtime_metadata = v.runtime_metadata !== undefined
    ? (Array.isArray(v.runtime_metadata) ? v.runtime_metadata as EffortDiagnostic[] : fail('runtime_metadata must be an array'))
    : undefined;

  if (protocol === 'v1') {
    const frozen_roster = validateFrozenRoster(v.frozen_roster, protocol);
    validateV1CheckpointState(v.state, base.phase, reqInt(v.max_rounds, 'max_rounds', 1));
    return {
      ...base,
      frozen_roster,
      protocol: 'v1',
      max_rounds: v.max_rounds as number,
      roles: {
        deliberators: v.roles.deliberators as string[],
        decider,
        summarizer: reqString(v.roles.summarizer, 'roles.summarizer'),
        verifier: reqString(v.roles.verifier, 'roles.verifier'),
      },
      pending,
      audit_digest: v.audit_digest !== undefined
        ? (isObj(v.audit_digest) && typeof v.audit_digest.count === 'number' && typeof v.audit_digest.tail === 'string'
          ? v.audit_digest as { count: number; tail: string }
          : fail('audit_digest must be { count: number, tail: string }'))
        : undefined,
      runtime_metadata,
    };
  }

  // v2: state shape + mandatory audit prefix digest.
  const frozen_roster = validateFrozenRoster(v.frozen_roster, protocol);
  validateV2CheckpointState(v.state, base.phase);
  // Item 4 slice 3: v2 pending is consumable now (graceful-pause resume).
  // Shape is validated by validatePending above; the engine consumes it
  // phase-gated (only the in-flight phase's calls restore), so a stale
  // pending (e.g. a pause during the phase6 assembly tail) is safely
  // ignored rather than rejected.
  // Role-key migration (round-5 item P1): role calls moved from
  // `phase<N>:...` keys to the disjoint `role:...` namespace, so no
  // participant id can ever collide with a role key. Checkpoints
  // written by older code carry the old keys; translate them here —
  // this pending copy is what the v2 engine consumes (v1 returns
  // before this point and uses participant-id keys, so it needs no
  // migration). New-scheme keys win if both are present.
  if (pending !== undefined) migrateRoleKeys(pending, frozen_roster.deliberators);
  if (!isObj(v.audit_digest)) fail('v2 audit_digest is required');
  if (typeof v.audit_digest.count !== 'number' || !Number.isInteger(v.audit_digest.count) || v.audit_digest.count < 0) {
    fail('v2 audit_digest.count must be a non-negative integer');
  }
  if (typeof v.audit_digest.tail !== 'string' || !/^[0-9a-f]{64}$/.test(v.audit_digest.tail)) {
    fail('v2 audit_digest.tail must be a 64-hex hash (the prefix chain head)');
  }
  return {
    ...base,
    frozen_roster,
    protocol: 'v2',
    roles: {
      deliberators: v.roles.deliberators as string[],
      decider,
      summarizer: v.roles.summarizer !== undefined ? reqString(v.roles.summarizer, 'roles.summarizer') : undefined,
      verifier: v.roles.verifier !== undefined ? reqString(v.roles.verifier, 'roles.verifier') : undefined,
    },
    pending,
    audit_digest: v.audit_digest as { count: number; tail: string },
    runtime_metadata,
  };
}
