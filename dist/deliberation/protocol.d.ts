/**
 * The deliberation protocol:
 *
 *   Round 1 (blind) → Rounds 2..N (cross-examination) → summarize → verify → decide
 *
 * Isolation contract (R02): every round's request is built FRESH from an
 * explicit allowlist — the topic plus (from round 2 on) the other
 * participants' previous-round responses. No conversation history is carried
 * over. A participant never sees its own previous text, and never sees
 * anything older than the immediately previous round.
 *
 * Anonymity scope (R12): cross-exam labels are re-mapped per round per
 * recipient (观点A/B/C, freshly shuffled). This is pseudonymity against
 * label bias, not strong anonymity — writing style can still leak identity,
 * and post-processing stages see real participant IDs for audit.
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
import type { ParticipantConfig, WitanConfig } from '../config/types.js';
import type { AIProvider } from '../providers/types.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import { QuotaScheduler } from './scheduler.js';
import { type DeliberationResult } from './output.js';
import { type Checkpoint, type PendingStage } from './checkpoint.js';
export type { DeliberationResult };
export interface DeliberationOptions {
    onEvent?: (event: string) => void;
    /** Override provider creation (testing, custom transports). */
    createProvider?: (id: string, cfg: ParticipantConfig) => AIProvider;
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
