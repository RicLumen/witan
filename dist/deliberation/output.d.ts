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
    /**
     * id → anonymous tag for this run (观点A/B/…). Models see only the tags.
     * The host uses this map to read the transcript. Always present; {} when
     * the run blocked before a roster existed.
     */
    participantLabels: Record<string, string>;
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
/**
 * Usage provenance label for display (S0 §5). Unknown usage is never
 * rendered as zero. A reported usage names where it was observed:
 * gateway, a direct endpoint, or a source the transport could not
 * classify. Those three are different facts.
 */
export type ReceiptUsageLabel = '网关报告' | '直连报告' | '来源未知' | '估算' | '未知';
export declare function receiptUsageLabel(receipt: ProviderReceipt): ReceiptUsageLabel;
/**
 * Three independent model-report facts (UAA-L05). Not a status enum:
 * a missing receipt field, proof the upstream omitted the model, and
 * an unknown upstream report on a gateway receipt can be judged apart,
 * and the first can be true together with either of the other two.
 */
export interface ReceiptLabelFacts {
    /** `reportedModel` is null. Display 「回执未报」. */
    receiptUnreported: boolean;
    /** `upstreamReported === false`. Display 「上游未报」. */
    upstreamUnreported: boolean;
    /** Gateway receipt with no upstream metadata. Display 「上游是否报告未知」. */
    upstreamReportUnknown: boolean;
}
export declare function receiptLabelFacts(receipt: ProviderReceipt): ReceiptLabelFacts;
/**
 * One-line human rendering of a receipt, or null when absent.
 * Mismatch = reported model differs from requested (both present).
 * Missing usage numbers render as 未知, never zero.
 * 「回执未报」「上游未报」「上游是否报告未知」 are separate notes.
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
    /** True when source metadata proves the upstream omitted the model. */
    upstreamReported?: boolean;
    receiptUnreported: boolean;
    upstreamUnreported: boolean;
    upstreamReportUnknown: boolean;
    /** Gateway response headers, when the receipt carried them. */
    gatewayReported?: ProviderReceipt['gatewayReported'];
    /** Continuation hops, when the receipt carried them. */
    hops?: ProviderReceipt['hops'];
}
/** Structured receipt ledger for a v1 result (MCP projection input). */
export declare function collectV1Receipts(result: DeliberationResult): V1ReceiptEntry[];
/**
 * One row of the v2 attempt ledger. Structural so this module does not
 * import the metering module (that module's audit types already depend
 * on consensus types, which depend on this file).
 */
export interface LedgerReceiptRow {
    attemptId: string;
    cls: string;
    provider: string;
    ok: boolean;
    requestedModel?: string;
    reportedModel?: string | null;
    gatewayVisibility?: ProviderReceipt['source'];
    usageSource?: 'reported' | 'mixed' | 'estimated' | 'unknown';
    reportedInputTokens?: number;
    reportedOutputTokens?: number;
    reportedCachedTokens?: number;
    reportedReasoningTokens?: number;
    upstreamAttempts?: number;
    upstreamReported?: boolean;
    /** Copied from the receipt. Gateway-reported identity, not verification. */
    gatewayReported?: {
        provider?: string;
        model?: string;
    };
    /** Continuation hops copied off the receipt. Not recomputed. */
    hops?: ProviderReceipt['hops'];
}
/** MCP / CLI projection of one ledger row. Fields copy the row; they are not recomputed usage. */
export interface V2ReceiptEntry {
    attemptId: string;
    participant: string;
    cls: string;
    requestedModel?: string;
    reportedModel?: string | null;
    mismatch: boolean;
    source?: ProviderReceipt['source'];
    usageSource?: LedgerReceiptRow['usageSource'];
    reportedInputTokens?: number;
    reportedOutputTokens?: number;
    reportedCachedTokens?: number;
    reportedReasoningTokens?: number;
    upstreamAttempts?: number;
    upstreamReported?: boolean;
    receiptUnreported: boolean;
    upstreamUnreported: boolean;
    upstreamReportUnknown: boolean;
    ok: boolean;
    gatewayReported?: {
        provider?: string;
        model?: string;
    };
    hops?: ProviderReceipt['hops'];
}
/** Project the v2 attempt ledger. Missing ledger (older results) is an empty list, not fabricated rows. */
export declare function collectV2Receipts(usage: readonly LedgerReceiptRow[] | undefined): V2ReceiptEntry[];
/**
 * Human line for one ledger row that carries a receipt. Rows that failed
 * before a receipt (no requested model) are omitted. Reported token
 * fields are copied; budget estimates are not rendered as receipt usage.
 */
export declare function formatLedgerReceipt(row: LedgerReceiptRow): string | null;
/** Observation-source label for display (S0 §Quota). */
export declare function poolSourceLabel(source: QuotaObservationSource | undefined): string;
/**
 * One-line human rendering of a pool observation, or null when there is no
 * observation at all. Unknown remaining renders as 剩余未知, never zero and
 * never unlimited; a present remaining always carries its source and time
 * (unknown parts rendered as such, never omitted silently). Pool state
 * labels are only the loadable ones (`declared` / `unknown`). A legacy
 * `verified` string is not rendered as 「已证实」 (UAA-L07 / UAA-L08).
 * max_concurrency renders as declared, not enforced.
 */
export declare function formatPoolObservation(label: string, obs?: PoolObservation): string | null;
/**
 * The first ```json fence.
 * `missing`: no opening ```json, or an opening fence with no closing fence.
 * `invalid`: a fence closed, but no candidate parsed. A closing fence is
 * tried at every ```, not only the first: a ```typescript sample inside
 * a JSON string is not the end of the block. The first slice that
 * JSON.parses wins.
 */
export type JsonBlockResult = {
    ok: true;
    value: unknown;
} | {
    ok: false;
    reason: 'missing' | 'invalid';
};
export declare function extractJsonBlock(text: string): JsonBlockResult;
/** Record a missing fence and invalid JSON as different errors. */
export declare function takeJsonBlock(text: string, errors: string[], what: string): unknown | null;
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
