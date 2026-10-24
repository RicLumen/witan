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
import type { ParticipantConfig } from '../config/types.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import type { RoundResult, StageStatus, VerificationResult } from './output.js';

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
  quota?: { rpm?: number; rpd?: number };
  quota_group?: string;
  free_tier?: boolean;
}

export interface FrozenRoster {
  deliberators: string[];
  decider: string;
  summarizer: string;
  summarizerFallback: boolean;
  verifier: string | null;
  degraded: { id: string; reason?: string; detail?: string }[];
  participants: FrozenParticipant[];
}

export interface PendingRoundResponse {
  ok: boolean;
  text?: string;
  error?: string;
}

export interface PendingStage {
  /** Stage in progress: v1 'round:N' | 'summarize' | 'verify' | 'decide'; v2 a phase name. */
  phase: string;
  /** Per-participant settled round outputs (success and genuine failure). Absent = not executed. */
  responses?: Record<string, PendingRoundResponse>;
  /** Per-receiver anonymized views, computed once at round start; re-issues reuse them verbatim. */
  views?: Record<string, { name: string; text: string }[]>;
  /** Settled single-call-stage result; absent = not executed. */
  result?: { ok: true; output: string } | { ok: false; error: string };
}

/** v1 engine state at a completed phase boundary. */
export interface V1CheckpointState {
  rounds: RoundResult[];
  summaryMarkdown: string;
  /** 'skipped' here means "stage not yet run" (pre-summarize checkpoints). */
  summaryStatus: StageStatus['status'];
  /** null before the verify stage has run. */
  verification: VerificationResult | null;
  stages: StageStatus[];
  parseErrors: string[];
  degraded: { id: string; reason?: string; detail?: string }[];
  startedAt: string;
}

export interface Checkpoint {
  schema_version: 1;
  job_id: string;
  protocol: 'v1' | 'v2';
  /** Last completed phase boundary: v1 'preflight' | 'round:N' | 'summarize' | 'verify'; v2 a phase name. */
  phase: string;
  state: unknown;
  /** Only on graceful-pause checkpoints; crash checkpoints never carry it (memory-only). */
  pending?: PendingStage;
  audit_digest?: { count: number; tail: string };
  /** Scheduler attempt count at checkpoint time; resume seeds from it (report scope). */
  calls_made: number;
  topic: string;
  max_rounds: number;
  roles: { deliberators: string[]; decider: string; summarizer: string; verifier: string };
  frozen_roster: FrozenRoster;
  runtime_metadata?: EffortDiagnostic[];
  updated_at: string;
}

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

/** Project a loader-resolved participant config to its freezable subset. Never copies api_key. */
export function projectFrozenParticipant(id: string, cfg: ParticipantConfig): FrozenParticipant {
  if (typeof cfg.transport !== 'string' || !cfg.transport) {
    throw new Error(`checkpoint: participant "${id}" has no transport; cannot freeze roster`);
  }
  const out: FrozenParticipant = { id, transport: cfg.transport };
  if (cfg.model !== undefined) out.model = cfg.model;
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
  if (cfg.quota !== undefined) {
    const quota: { rpm?: number; rpd?: number } = {};
    if (cfg.quota.rpm !== undefined) quota.rpm = cfg.quota.rpm;
    if (cfg.quota.rpd !== undefined) quota.rpd = cfg.quota.rpd;
    out.quota = quota;
  }
  if (cfg.quota_group !== undefined) out.quota_group = cfg.quota_group;
  if (cfg.free_tier !== undefined) out.free_tier = cfg.free_tier;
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

function validatePending(v: unknown): PendingStage {
  if (!isObj(v)) fail('pending must be an object');
  const phase = reqString(v.phase, 'pending.phase');
  const pending: PendingStage = { phase };
  if (v.responses !== undefined) {
    if (!isObj(v.responses)) fail('pending.responses must be an object');
    const responses: Record<string, PendingRoundResponse> = {};
    for (const [k, r] of Object.entries(v.responses)) {
      if (!isObj(r) || typeof r.ok !== 'boolean') fail(`pending.responses[${k}].ok must be a boolean`);
      responses[k] = { ok: r.ok, text: optString(r.text, `pending.responses[${k}].text`), error: optString(r.error, `pending.responses[${k}].error`) };
    }
    pending.responses = responses;
  }
  if (v.views !== undefined) {
    if (!isObj(v.views)) fail('pending.views must be an object');
    const views: Record<string, { name: string; text: string }[]> = {};
    for (const [k, view] of Object.entries(v.views)) {
      if (!Array.isArray(view) || view.some((e) => !isObj(e) || typeof e.name !== 'string' || typeof e.text !== 'string')) {
        fail(`pending.views[${k}] must be an array of { name, text }`);
      }
      views[k] = view as { name: string; text: string }[];
    }
    pending.views = views;
  }
  if (v.result !== undefined) {
    if (!isObj(v.result) || typeof v.result.ok !== 'boolean') fail('pending.result.ok must be a boolean');
    // A settled call can legitimately return '' (or fail with an empty
    // message): rejecting it here would make a valid pause checkpoint
    // unresumable. Empty outputs flow into the existing parse-degrade
    // path on resume instead of failing validation.
    pending.result = v.result.ok
      ? { ok: true, output: reqStringAllowEmpty(v.result.output, 'pending.result.output') }
      : { ok: false, error: reqStringAllowEmpty(v.result.error, 'pending.result.error') };
  }
  return pending;
}

function validateFrozenRoster(v: unknown): FrozenRoster {
  if (!isObj(v)) fail('frozen_roster must be an object');
  if (!Array.isArray(v.deliberators) || v.deliberators.some((d) => typeof d !== 'string')) fail('frozen_roster.deliberators must be string[]');
  reqString(v.decider, 'frozen_roster.decider');
  reqString(v.summarizer, 'frozen_roster.summarizer');
  if (typeof v.summarizerFallback !== 'boolean') fail('frozen_roster.summarizerFallback must be a boolean');
  if (v.verifier !== null && typeof v.verifier !== 'string') fail('frozen_roster.verifier must be a string or null');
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
    if (!isObj(p.quota) || Object.keys(p.quota).some((k) => k !== 'rpm' && k !== 'rpd') ||
        (p.quota.rpm !== undefined && typeof p.quota.rpm !== 'number') ||
        (p.quota.rpd !== undefined && typeof p.quota.rpd !== 'number')) {
      fail('frozen_roster.participants[].quota must contain only numeric rpm/rpd');
    }
  }
  return v as unknown as FrozenRoster;
}

/** Validate the v1 engine state inside a checkpoint (shape + phase consistency). */
export function validateV1CheckpointState(v: unknown, phase: string, maxRounds: number): V1CheckpointState {
  if (!isObj(v)) fail('v1 state must be an object');
  if (!Array.isArray(v.rounds)) fail('v1 state.rounds must be an array');
  if (typeof v.summaryMarkdown !== 'string') fail('v1 state.summaryMarkdown must be a string');
  if (typeof v.summaryStatus !== 'string') fail('v1 state.summaryStatus must be a string');
  if (v.verification !== null && !isObj(v.verification)) fail('v1 state.verification must be an object or null');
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

/** Validate an unknown value as a Checkpoint; throws with a precise reason. Never accepts secrets. */
export function validateCheckpoint(v: unknown): Checkpoint {
  if (!isObj(v)) fail('top level must be an object');
  if (v.schema_version !== 1) fail(`unsupported schema_version ${JSON.stringify(v.schema_version)} (this build supports 1)`);
  const cp: Checkpoint = {
    schema_version: 1,
    job_id: reqString(v.job_id, 'job_id'),
    protocol: v.protocol === 'v1' || v.protocol === 'v2' ? v.protocol : fail('protocol must be "v1" or "v2"'),
    phase: reqString(v.phase, 'phase'),
    state: v.state,
    calls_made: reqInt(v.calls_made, 'calls_made', 0),
    topic: reqString(v.topic, 'topic'),
    max_rounds: reqInt(v.max_rounds, 'max_rounds', 1),
    roles: (() => {
      if (!isObj(v.roles)) fail('roles must be an object');
      if (!Array.isArray(v.roles.deliberators) || v.roles.deliberators.some((d) => typeof d !== 'string')) fail('roles.deliberators must be string[]');
      return {
        deliberators: v.roles.deliberators as string[],
        decider: reqString(v.roles.decider, 'roles.decider'),
        summarizer: reqString(v.roles.summarizer, 'roles.summarizer'),
        verifier: reqString(v.roles.verifier, 'roles.verifier'),
      };
    })(),
    frozen_roster: validateFrozenRoster(v.frozen_roster),
    updated_at: reqString(v.updated_at, 'updated_at'),
  };
  // P2-1: a v1 checkpoint's state is validated here, not only at
  // resume time — otherwise a corrupt checkpoints.json passes the
  // startup gate and only fails when someone tries to resume it,
  // contradicting the "corrupt checkpoint fails startup" promise.
  // (v2 state shapes are slice 2's job; the envelope above still
  // applies to them.)
  if (cp.protocol === 'v1') validateV1CheckpointState(cp.state, cp.phase, cp.max_rounds);
  if (v.pending !== undefined) cp.pending = validatePending(v.pending);
  if (v.audit_digest !== undefined) {
    if (!isObj(v.audit_digest) || typeof v.audit_digest.count !== 'number' || typeof v.audit_digest.tail !== 'string') {
      fail('audit_digest must be { count: number, tail: string }');
    }
    cp.audit_digest = v.audit_digest as { count: number; tail: string };
  }
  if (v.runtime_metadata !== undefined) {
    if (!Array.isArray(v.runtime_metadata)) fail('runtime_metadata must be an array');
    cp.runtime_metadata = v.runtime_metadata as EffortDiagnostic[];
  }
  return cp;
}
