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
export type StageState = 'ok' | 'partial' | 'skipped' | 'failed' | 'unknown';
export interface ActionItem {
    id: string;
    title: string;
    detail: string;
    /** Who should carry it out. Slice 1 understands 'executor' and 'user'. */
    owner: 'executor' | 'user';
    verification: string;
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
}
export interface VerificationResult {
    status: 'passed' | 'failed' | 'skipped' | 'unknown';
    verifier: string;
    issues: string[];
    verifiedConclusion: string;
    correctedSummary?: string;
    rawText: string;
}
export interface RoundResponse {
    participant: string;
    ok: boolean;
    text?: string;
    error?: string;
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
    degraded: {
        id: string;
        reason?: string;
        detail?: string;
    }[];
    rounds: RoundResult[];
    summaryMarkdown: string;
    summaryStatus: StageState;
    verification: VerificationResult;
    decision: DecisionRecord;
    /** ONLY the decider-approved actions. Empty when none approved or parse failed. */
    actionItems: ActionItem[];
    /** Machine-readable parse problems; empty when everything parsed cleanly. */
    parseErrors: string[];
    callsMade: number;
    startedAt: string;
    finishedAt: string;
}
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
}
/** Strict decision parse. No substring guessing (R08). */
export declare function parseDecision(raw: unknown, errors: string[]): ParsedDecision;
