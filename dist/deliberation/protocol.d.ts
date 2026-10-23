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
}
export declare function deliberate(topic: string, config: WitanConfig, opts?: DeliberationOptions): Promise<DeliberationResult>;
