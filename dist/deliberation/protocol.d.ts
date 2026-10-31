/**
 * The deliberation protocol:
 *
 *   Round 1 (blind) → Rounds 2..N (cross-examination) → summarize → verify → decide
 *
 * Isolation contract (R02): every round's request is built FRESH from an
 * explicit allowlist — the topic plus (from round 2 on) the immediately
 * previous round, including the recipient's own previous reply so "what
 * did you change" is grounded. No conversation history is carried over,
 * and nothing older than that round is included.
 *
 * Anonymity scope (R12): each deliberator gets one anonymous tag for the
 * whole run (观点A/B/…, shuffled once at start and restored from the
 * checkpoint). Cross-exam, later rounds, and the summarizer/verifier/decider
 * transcript all use those tags. The id→label map is only on the result
 * (and the checkpoint, so resume does not reshuffle). This is pseudonymity
 * against label bias, not strong anonymity — writing style can still leak
 * identity.
 *
 * Checkpoint & resume (item 4, slice 1): phase-boundary checkpoints
 * (preflight, each round, summarize, verify) plus a memory-only
 * pending accumulator for the in-progress stage. Restored outputs
 * are never re-issued; missing calls are re-issued with views frozen
 * at round start. See docs/protocols/checkpoint-resume.md.
 *
 * Failure model (R03/R04): every model call is isolated. A failed call
 * degrades that participant for that call; a round needs ≥1 success.
 * Special roles degrade explicitly: verifier absent → verification skipped
 * (marked, never faked); summarizer absent → decider covers (marked as
 * fallback); decider absent → structured block before any spend.
 */
import { type ParticipantConfig, type WitanConfig } from '../config/types.js';
import type { AIProvider } from '../providers/types.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import { QuotaScheduler } from './scheduler.js';
import { type DeliberationResult } from './output.js';
import { type Checkpoint, type PendingStage } from './checkpoint.js';
import type { EvidenceCapability } from '../admission/evidence.js';
export type { DeliberationResult };
export interface DeliberationOptions {
    onEvent?: (event: string) => void;
    /** Override provider creation (testing, custom transports). */
    createProvider?: (id: string, cfg: ParticipantConfig) => AIProvider;
    /**
     * Restricted-read evidence per participant id (spec §8), produced by the
     * verification flow. Absent evidence fails CLI admission (fail-closed);
     * tool-free transports do not need it.
     */
    evidenceByParticipant?: Record<string, EvidenceCapability>;
    /**
     * Per-call docs supplier for restricted-read providers (slice 1 engine
     * integration): called with (participantId, phase) before each provider
     * call; a non-empty return is passed as restrictedRead.docs on that
     * call. Absent/empty leaves prompts unchanged (a configured provider
     * still sandboxes, with an empty docs dir). Phases: 'deliberate',
     * 'summarize', 'verify', 'decide'. Restored calls are never re-issued,
     * so the supplier is only consulted for fresh calls.
     */
    restrictedReadDocs?: (participantId: string, phase: string) => {
        name: string;
        content: string;
    }[] | undefined;
    /** Override quota scheduler (testing). */
    scheduler?: QuotaScheduler;
    signal?: AbortSignal;
    /**
     * reasoning_effort diagnostics snapshot (runtime spec §2/§5): invoked
     * once, right after participant resolution at run preparation, with
     * one frozen record per constructed participant. Reporting surfaces
     * (MCP job metadata, CLI summary) consume it; it is NOT part of the
     * deliberation result and never feeds protocol decisions.
     */
    onEffortDiagnostics?: (diagnostics: EffortDiagnostic[]) => void;
    /**
     * Checkpoint resume (spec: checkpoint-resume, slice 1). When set,
     * restore this checkpoint instead of starting fresh. The checkpoint
     * is authoritative: topic, rounds and roles come from it. A
     * caller-supplied scheduler owns its own seeding (JobManager builds
     * it with initialCallsMade); only an engine-built scheduler seeds
     * from resumeFrom.calls_made.
     */
    resumeFrom?: Checkpoint;
    /** Job id for checkpoint emission; required with onCheckpoint. */
    checkpointJobId?: string;
    /**
     * Synchronous sink, called at each completed phase boundary (MCP
     * jobs only; CLI one-shots omit it and never checkpoint). A sink
     * failure propagates and fails the run (fail-stop, never silent).
     */
    onCheckpoint?: (cp: Checkpoint) => void;
    /**
     * Mutable holder for the in-flight pending accumulator (memory
     * only, never written at boundaries). Slice 3's shutdown flush
     * reads it to build a pause checkpoint.
     */
    pendingHolder?: {
        current: PendingStage | undefined;
    };
}
export declare function deliberate(topic: string, config: WitanConfig, opts?: DeliberationOptions): Promise<DeliberationResult>;
