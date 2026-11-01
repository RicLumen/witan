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
import { type FrozenConnectionBinding } from '../connections/admission.js';
import type { ResolvedConnection } from '../connections/auth-resolver.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import type { CallSnapshot, DocumentManifest } from '../admission/manifest.js';
import type { ConfirmationVote, ConsensusActionItem, ConsensusDissent, ConsensusV2Config, FinalPackageSnapshot, ProposalEnvelope, RiskRecord, ValidBallot } from '../consensus/types.js';
import type { RankedCandidate } from '../consensus/host.js';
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
export declare class ResumeRefusedError extends Error {
    name: "ResumeRefusedError";
    constructor(message: string);
}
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
    degraded: {
        id: string;
        reason?: string;
        detail?: string;
    }[];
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
    views?: Record<string, {
        name: string;
        text: string;
        own?: boolean;
    }[]>;
    /** Settled single-call-stage result; absent = not executed. */
    result?: {
        ok: true;
        output: string;
        receipt?: ProviderReceipt;
    } | {
        ok: false;
        error: string;
        receipt?: ProviderReceipt;
    };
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
    degraded: {
        id: string;
        reason?: string;
        detail?: string;
    }[];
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
    admission: {
        upper: number;
        nominal: number;
    };
    /**
     * Completed phases in order. The wire type admits the full Ctx
     * status union (the engine's live array has it); the validator
     * restricts checkpoint phases[] to ok|partial — a failed phase ends
     * the run and never checkpoints.
     */
    phases: {
        phase: string;
        status: 'ok' | 'partial' | 'failed' | 'skipped';
        detail?: string;
    }[];
    parseErrors: string[];
    degraded: {
        id: string;
        reason?: string;
        detail?: string;
    }[];
    /** Frozen voter set E (proposal authors in proposal order). */
    frozenE: string[];
    /** Frozen resolved consensus parameters (protocol behavior must not drift across resume). */
    consensus_v2: Required<ConsensusV2Config>;
    /** CallBudget counts per class (logical calls; the v2 result's callsMade). */
    calls: Record<string, number>;
    /** TokenBudget snapshot (consumed + admission bound). */
    tokens: {
        consumed: number;
        bound: number;
    };
    usage: AttemptUsage[];
    risks: RiskRecord[];
    pendingRisks: RiskRecord[];
    finalGaps: InformationGap[];
    finalGapsBlock: boolean;
    proposals?: ProposalEnvelope[];
    validBallots?: ValidBallot[];
    ranked?: RankedCandidate[];
    selected?: RankedCandidate[];
    K_eff?: number;
    directions?: V2DirectionSnapshot[];
    candidateCatalog?: V2DirectionSnapshot[];
    dirIndex?: [string, string][];
    grayPairsUsed?: number;
    refined?: [string, V2RefinedSnapshot][];
    directionBlocked?: string[];
    /** Viable direction ids, in directions order (resolved via candidateCatalog on restore). */
    viable?: string[];
    selectedDirectionId?: string;
    decisionRationale?: string;
    finalPkg?: {
        conclusion: string;
        actions: ConsensusActionItem[];
        confidence: 'high' | 'medium' | 'low';
    };
    dissentItems?: ConsensusDissent[];
    mergedIds?: string[];
    snapshot?: FinalPackageSnapshot;
    material_hash?: string;
    materialVersion?: number;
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
    roles: {
        deliberators: string[];
        decider: string;
        summarizer: string;
        verifier: string;
    };
    audit_digest?: {
        count: number;
        tail: string;
    };
}
/** v2 checkpoint: no max_rounds (v2 loops are bounded by consensus_v2 params, frozen in state). */
export interface CheckpointV2 extends CheckpointBase {
    protocol: 'v2';
    /** Last completed phase boundary: a phase name ('phase1'..'phase6'). */
    phase: string;
    roles: {
        deliberators: string[];
        decider: string;
        summarizer?: string;
        verifier?: string;
    };
    /** v2 REQUIRED: the audit prefix digest (event count + tail hash). The resumed ledger chains from it. */
    audit_digest: {
        count: number;
        tail: string;
    };
}
export type Checkpoint = CheckpointV1 | CheckpointV2;
/**
 * Freeze a connection's declared identity (round-2 fix). Only
 * non-secret identity: endpoint, wire protocol, profile, scheme,
 * credential id. Returns undefined when the connection is not
 * declared; the factory refuses undeclared connections at run
 * preparation, so a frozen roster normally always carries a binding
 * for gateway participants.
 */
export declare function freezeConnectionBinding(name: string, connections: Record<string, ConnectionConfig> | undefined, auth: Record<string, AuthDeclaration> | undefined): FrozenConnectionBinding | undefined;
/**
 * Re-derive a ResolvedConnection from current declarations for the
 * resume-time checkFrozenBinding call. Credential existence is NOT
 * re-verified here (no store at this layer); the factory resolves and
 * refuses unconfigured connections at provider construction, after
 * the binding comparison has already refused silent switches.
 */
export declare function currentConnectionForBinding(name: string, connections: Record<string, ConnectionConfig> | undefined, auth: Record<string, AuthDeclaration> | undefined): ResolvedConnection | undefined;
/** Re-run the frozen binding check for a resumed gateway participant. */
export declare function checkResumedConnectionBinding(frozen: FrozenParticipant, connections: Record<string, ConnectionConfig> | undefined, auth: Record<string, AuthDeclaration> | undefined): {
    ok: boolean;
    reason?: string;
};
/** Project a loader-resolved participant config to its freezable subset. Never copies api_key. */
export declare function projectFrozenParticipant(id: string, cfg: ParticipantConfig, connections?: Record<string, ConnectionConfig>, auth?: Record<string, AuthDeclaration>): FrozenParticipant;
/** Validate the v1 engine state inside a checkpoint (shape + phase consistency). */
export declare function validateV1CheckpointState(v: unknown, phase: string, maxRounds: number): V1CheckpointState;
/** v2 phase names in order; a checkpoint phase is one of these (shared with the v2 engine's skip logic). */
export declare const V2_PHASE_ORDER: string[];
/**
 * Call-class universe for v2 checkpoint validation. MUST match
 * CALL_CLASSES in consensus/metering.ts (a test pins them equal);
 * kept as a local list here so this module never runtime-imports the
 * consensus metering module (metering -> scheduler -> stores ->
 * checkpoint would be an import cycle).
 */
export declare const V2_CALL_CLASSES: string[];
/** Validate the v2 engine state inside a checkpoint (shape + phase consistency + cross-references). */
export declare function validateV2CheckpointState(v: unknown, phase: string): V2CheckpointState;
/** Validate an unknown value as a Checkpoint; throws with a precise reason. Never accepts secrets. */
/**
 * Old-scheme role-call key → new-scheme `role:...` key (round-5 item P1).
 * Participant keys (`phase1:<id>`, `phase2:<id>`, `phase6:<id>:r<n>`)
 * are never renamed. Exception: `phase2:tiebreak` is a BALLOT key when
 * a deliberator is literally named `tiebreak` (the ballot key never
 * changed) — it migrates to the role key only when no such deliberator
 * exists. Unknown keys pass through unchanged.
 */
export declare function migrateRoleKey(key: string, deliberators: readonly string[]): string;
export declare function validateCheckpoint(v: unknown): Checkpoint;
export {};
