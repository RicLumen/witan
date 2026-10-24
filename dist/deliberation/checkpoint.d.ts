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
    quota?: {
        rpm?: number;
        rpd?: number;
    };
    quota_group?: string;
    free_tier?: boolean;
}
export interface FrozenRoster {
    deliberators: string[];
    decider: string;
    summarizer: string;
    summarizerFallback: boolean;
    verifier: string | null;
    degraded: {
        id: string;
        reason?: string;
        detail?: string;
    }[];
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
    views?: Record<string, {
        name: string;
        text: string;
    }[]>;
    /** Settled single-call-stage result; absent = not executed. */
    result?: {
        ok: true;
        output: string;
    } | {
        ok: false;
        error: string;
    };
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
    degraded: {
        id: string;
        reason?: string;
        detail?: string;
    }[];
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
    audit_digest?: {
        count: number;
        tail: string;
    };
    /** Scheduler attempt count at checkpoint time; resume seeds from it (report scope). */
    calls_made: number;
    topic: string;
    max_rounds: number;
    roles: {
        deliberators: string[];
        decider: string;
        summarizer: string;
        verifier: string;
    };
    frozen_roster: FrozenRoster;
    runtime_metadata?: EffortDiagnostic[];
    updated_at: string;
}
/** Project a loader-resolved participant config to its freezable subset. Never copies api_key. */
export declare function projectFrozenParticipant(id: string, cfg: ParticipantConfig): FrozenParticipant;
/** Validate the v1 engine state inside a checkpoint (shape + phase consistency). */
export declare function validateV1CheckpointState(v: unknown, phase: string, maxRounds: number): V1CheckpointState;
/** Validate an unknown value as a Checkpoint; throws with a precise reason. Never accepts secrets. */
export declare function validateCheckpoint(v: unknown): Checkpoint;
