/**
 * Structured deliberation output.
 *
 * Trust chain (R07/R08/R20):
 * - The summarizer proposes CANDIDATE actions.
 * - The verifier checks them (structured, not substring-guessed).
 * - The decider outputs the FINAL approved list as strict JSON.
 * - `result.actionItems` is ONLY the decider's approved list. Never the draft.
 * - Parse failures are explicit states, never silent defaults.
 */
import type { ProviderReceipt } from '../providers/types.js';
import type { PoolObservation, QuotaObservationSource } from '../config/types.js';
export type StageState = 'ok' | 'partial' | 'skipped' | 'failed' | 'unknown';
export interface ActionItem {
    id: string;
    title: string;
    detail: string;
    /** Who should carry it out. Slice 1 understands 'executor' and 'user'. */
    owner: 'executor' | 'user';
    verification: string;
}
export interface InformationGap {
    /** Stable id assigned by witan at parse time (gap-1, gap-2, ...). */
    id: string;
    /** The missing information, phrased as a question. */
    question: string;
    /** Why the conclusion cannot be trusted without it. */
    why_needed: string;
    /** Model-suggested place to look; advisory only, the host decides. */
    suggested_source?: string;
}
export interface DecisionRecord {
    decider: string;
    /** 'fallback' when the configured decider was unavailable and summarizer covered. Never silent. */
    decidedBy: string;
    conclusion: string;
    confidence: 'high' | 'medium' | 'low' | 'unknown';
    dissent: string[];
    approvedActions: ActionItem[];
    /** Raw decider text, kept for audit. */
    rawText: string;
    /** The decider attempt's receipt, when recorded (S0 §5). */
    receipt?: ProviderReceipt;
}
export interface VerificationResult {
    status: 'passed' | 'failed' | 'skipped' | 'unknown';
    verifier: string;
    issues: string[];
    verifiedConclusion: string;
    correctedSummary?: string;
    rawText: string;
    /** The verifier attempt's receipt, when recorded (S0 §5). */
    receipt?: ProviderReceipt;
}
export interface RoundResponse {
    participant: string;
    ok: boolean;
    text?: string;
    error?: string;
    /** The attempt's receipt, when recorded (S0 §5). */
    receipt?: ProviderReceipt;
}
export interface RoundResult {
    round: number;
    blind: boolean;
    responses: RoundResponse[];
}
export interface StageStatus {
    stage: 'rounds' | 'summarize' | 'verify' | 'decide';
    status: StageState;
    detail?: string;
}
export interface DeliberationResult {
    topic: string;
    /** Overall outcome. 'partial' means some stages degraded; see stages[]. */
    status: 'completed' | 'partial' | 'blocked';
    stages: StageStatus[];
    participants: string[];
    /** The roster's summarizer id (receipt attribution for the summarize stage). */
    summarizer?: string;
    degraded: {
        id: string;
        reason?: string;
        detail?: string;
    }[];
    rounds: RoundResult[];
    summaryMarkdown: string;
    summaryStatus: StageState;
    /** The summarizer attempt's receipt, when recorded (S0 §5). */
    summaryReceipt?: ProviderReceipt;
    verification: VerificationResult;
    decision: DecisionRecord;
    /** ONLY the decider-approved actions. Empty when none approved or parse failed. */
    actionItems: ActionItem[];
    /** Structured information gaps reported by the decider; [] when none. Always present. */
    informationGaps: InformationGap[];
    /** True when the decider judges the gaps block the conclusion (actions then forced empty). */
    gapsBlockConclusion: boolean;
    /** Machine-readable parse problems; empty when everything parsed cleanly. */
    parseErrors: string[];
    callsMade: number;
    startedAt: string;
    finishedAt: string;
}
/** Usage provenance label for display (S0 §5). Unknown is never rendered as zero. */
export type ReceiptUsageLabel = '网关报告' | '回执报告' | '估算' | '未知';
export declare function receiptUsageLabel(receipt: ProviderReceipt): ReceiptUsageLabel;
/**
 * One-line human rendering of a receipt, or null when absent.
 * Mismatch = reported model differs from requested (both present).
 * Missing usage numbers render as 未知, never zero.
 */
export declare function formatReceipt(label: string, receipt?: ProviderReceipt): string | null;
export interface V1ReceiptEntry {
    stage: string;
    participant: string;
    requestedModel: string;
    reportedModel: string | null;
    mismatch: boolean;
    usage: ProviderReceipt['usage'];
    usageLabel: ReceiptUsageLabel;
    source: ProviderReceipt['source'];
}
/** Structured receipt ledger for a v1 result (MCP projection input). */
export declare function collectV1Receipts(result: DeliberationResult): V1ReceiptEntry[];
/** Observation-source label for display (S0 §Quota). */
export declare function poolSourceLabel(source: QuotaObservationSource | undefined): string;
/**
 * One-line human rendering of a pool observation, or null when there is no
 * observation at all. Unknown remaining renders as 剩余未知, never zero and
 * never unlimited; a present remaining always carries its source and time
 * (unknown parts rendered as such, never omitted silently). A verified
 * pool_state renders as config-declared only (attribution unverified —
 * S4 has no evidence binding); max_concurrency renders as declared, not
 * enforced.
 */
export declare function formatPoolObservation(label: string, obs?: PoolObservation): string | null;
/** Extract the first ```json fenced block; null when absent. */
export declare function extractJsonBlock(text: string): unknown | null;
/**
 * Strict action-item validation. Invalid items are dropped and reported —
 * never auto-promoted to executable placeholders (R20).
 */
export declare function parseActionItems(raw: unknown, errors: string[], context: string): ActionItem[];
export declare function parseSummary(raw: unknown, errors: string[]): {
    valid: boolean;
    conclusion: string;
    candidates: ActionItem[];
};
export interface ParsedVerification {
    valid: boolean;
    status: 'passed' | 'failed' | 'unknown';
    issues: string[];
    correctedSummary: string;
}
/** Strict verification parse. No substring guessing (R08). */
export declare function parseVerification(raw: unknown, errors: string[]): ParsedVerification;
export interface ParsedDecision {
    valid: boolean;
    conclusion: string;
    confidence: 'high' | 'medium' | 'low' | 'unknown';
    dissent: string[];
    approvedActions: ActionItem[];
    /** Leniently parsed gaps; malformed entries are dropped, never fatal. */
    informationGaps: InformationGap[];
    /** True only when the decider explicitly sets gaps_block_conclusion to true. */
    gapsBlockConclusion: boolean;
    /**
     * Gap-format problems. Kept SEPARATE from the decision's parse errors:
     * gap problems are audited but must never flip the decision's validity
     * or zero its actions (spec: malformed gap entries are dropped, the
     * decision itself is unaffected). The caller appends these to
     * parseErrors only after status/actionItems are computed.
     */
    gapErrors: string[];
}
/** Strict decision parse. No substring guessing (R08). */
/**
 * Shared information-gap parser (v1 decider JSON and v2 Phase 6
 * confirmation JSON use the same wire schema). Lenient by design:
 * malformed entries are dropped and reported through `pushError`,
 * never thrown; ids are assigned in kept order (gap-1, gap-2, …).
 * The caller owns the error prefix (v1: `decision.`, v2: `phase6:<voter>: `)
 * and decides what a reported error means — for both protocols a
 * gap-format problem must never fail the decision/vote itself.
 * Cap: 10 gaps; extras are dropped with a single error note.
 */
export declare function parseInformationGaps(rawGaps: unknown, rawFlag: unknown, pushError: (message: string) => void): {
    gaps: InformationGap[];
    block: boolean;
};
export declare function parseDecision(raw: unknown, errors: string[]): ParsedDecision;
