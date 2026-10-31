/**
 * Markdown reports for `witan deliberate --report`.
 * Pure functions so the CLI and tests share one wording.
 */
import type { DeliberationResult, InformationGap } from './deliberation/output.js';
import type { ConfirmationVote, ConsensusResultV2, RiskRecord } from './consensus/types.js';
import type { EffortDiagnostic } from './models/catalog.js';
export declare function informationGapLines(gaps: InformationGap[], block: boolean): string[];
/** Open blocker or major risks. Minor risks stay off this list. */
export declare function openMajorRisks(risks: Pick<RiskRecord, 'source_risk_id' | 'severity' | 'status' | 'text'>[]): typeof risks;
export declare function openMajorRiskLines(risks: Pick<RiskRecord, 'source_risk_id' | 'severity' | 'status' | 'text'>[]): string[];
export declare function confirmationTallyLine(votes: ConfirmationVote[], tallied?: {
    A: number;
    W_E: number;
}): string;
export declare function renderV1Report(result: DeliberationResult, effortDiags?: EffortDiagnostic[]): string;
export declare function renderV2Report(result: ConsensusResultV2, effortDiags?: EffortDiagnostic[]): string;
