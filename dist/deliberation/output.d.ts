/**
 * Structured deliberation output. Machines read the JSON; humans read the markdown.
 */
export interface ActionItem {
    id: string;
    title: string;
    detail: string;
    /** Who should carry it out: 'executor' (the configured executor role) or 'user' (human-in-the-loop). */
    owner: string;
    verification: string;
}
export interface DecisionRecord {
    decider: string;
    conclusion: string;
    confidence: 'high' | 'medium' | 'low';
    dissent: string[];
}
export interface RoundResult {
    round: number;
    blind: boolean;
    responses: {
        participant: string;
        text: string;
    }[];
}
export interface VerificationResult {
    passed: boolean;
    issues: string[];
    verifiedConclusion: string;
}
export interface DeliberationResult {
    topic: string;
    participants: string[];
    /** Participants that were unavailable and excluded (graceful degradation). */
    degraded: {
        id: string;
        reason?: string;
        detail?: string;
    }[];
    rounds: RoundResult[];
    summaryMarkdown: string;
    verification: VerificationResult;
    decision: DecisionRecord;
    actionItems: ActionItem[];
    startedAt: string;
    finishedAt: string;
}
/** Extract the first ```json fenced block; null when absent/invalid. */
export declare function extractJsonBlock(text: string): unknown | null;
export declare function normalizeActionItems(raw: unknown): ActionItem[];
