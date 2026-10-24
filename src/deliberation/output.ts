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
  degraded: { id: string; reason?: string; detail?: string }[];
  rounds: RoundResult[];
  summaryMarkdown: string;
  summaryStatus: StageState;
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

/** Extract the first ```json fenced block; null when absent. */
export function extractJsonBlock(text: string): unknown | null {
  const match = text.match(/```json\s*([\s\S]*?)```/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

const VALID_OWNERS = new Set(['executor', 'user']);

/**
 * Strict action-item validation. Invalid items are dropped and reported —
 * never auto-promoted to executable placeholders (R20).
 */
export function parseActionItems(raw: unknown, errors: string[], context: string): ActionItem[] {
  if (!Array.isArray(raw)) {
    errors.push(`${context}: expected an array of action items, got ${typeof raw}`);
    return [];
  }
  if (raw.length > 50) {
    errors.push(`${context}: exceeds maximum of 50 action items (${raw.length})`);
    return [];
  }
  const items: ActionItem[] = [];
  raw.forEach((entry, i) => {
    const prefix = `${context}[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${prefix}: not an object, dropped`);
      return;
    }
    const o = entry as Record<string, unknown>;
    const before = errors.length;
    const title = requiredText(o.title, errors, `${prefix}.title`);
    const detail = requiredText(o.detail, errors, `${prefix}.detail`);
    const verification = requiredText(o.verification, errors, `${prefix}.verification`);
    const owner = typeof o.owner === 'string' ? o.owner.trim() : '';
    if (!VALID_OWNERS.has(owner)) {
      errors.push(`${prefix}.owner: invalid owner "${owner}" (must be executor|user), dropped`);
    }
    if (errors.length !== before) return;
    items.push({
      id: `action-${i + 1}`,
      title,
      detail,
      owner: owner as 'executor' | 'user',
      verification,
    });
  });
  return items;
}

function requiredText(raw: unknown, errors: string[], field: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    errors.push(`${field}: expected a non-empty string`);
    return '';
  }
  return raw;
}

function stringList(raw: unknown, errors: string[], field: string): string[] {
  if (!Array.isArray(raw)) {
    const problem = `${field}: expected an array of non-empty strings (unparsed; see rawText)`;
    errors.push(problem);
    return [problem];
  }
  return raw.map((entry, i) => {
    const value = requiredText(entry, errors, `${field}[${i}]`);
    return value || `${field}[${i}]: unparsed; see rawText`;
  });
}

export function parseSummary(raw: unknown, errors: string[]): { valid: boolean; conclusion: string; candidates: ActionItem[] } {
  const before = errors.length;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('summarizer: missing or invalid JSON object');
    return { valid: false, conclusion: '', candidates: [] };
  }
  const o = raw as Record<string, unknown>;
  const conclusion = requiredText(o.conclusion, errors, 'summarizer.conclusion');
  const candidates = parseActionItems(o.candidates, errors, 'summarizer.candidates');
  return { valid: errors.length === before, conclusion, candidates };
}

export interface ParsedVerification {
  valid: boolean;
  status: 'passed' | 'failed' | 'unknown';
  issues: string[];
  correctedSummary: string;
}

/** Strict verification parse. No substring guessing (R08). */
export function parseVerification(raw: unknown, errors: string[]): ParsedVerification {
  const before = errors.length;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('verification: missing or invalid JSON object');
    return { valid: false, status: 'unknown', issues: ['Verification could not be parsed; see rawText'], correctedSummary: '' };
  }
  const o = raw as Record<string, unknown>;
  const passed = o.passed;
  if (typeof passed !== 'boolean') {
    errors.push('verification.passed: expected boolean');
  }
  const issues = stringList(o.issues, errors, 'verification.issues');
  if (typeof o.corrected_summary !== 'string') errors.push('verification.corrected_summary: expected string');
  if (passed === true && issues.length > 0) errors.push('verification: passed=true contradicts non-empty issues');
  const valid = errors.length === before;
  return {
    valid,
    status: valid ? (passed ? 'passed' : 'failed') : 'unknown',
    issues,
    correctedSummary: typeof o.corrected_summary === 'string' ? o.corrected_summary : '',
  };
}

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
export function parseInformationGaps(
  rawGaps: unknown,
  rawFlag: unknown,
  pushError: (message: string) => void,
): { gaps: InformationGap[]; block: boolean } {
  const gaps: InformationGap[] = [];
  let block = false;
  if (rawGaps !== undefined) {
    if (!Array.isArray(rawGaps)) {
      pushError('information_gaps: expected array');
    } else {
      for (let i = 0; i < rawGaps.length; i++) {
        if (gaps.length >= 10) {
          pushError('information_gaps: capped at 10, extras dropped');
          break;
        }
        const g = rawGaps[i] as Record<string, unknown> | null;
        if (!g || typeof g !== 'object' || Array.isArray(g)) {
          pushError(`information_gaps[${i}]: expected object`);
          continue;
        }
        if (typeof g.question !== 'string' || !g.question.trim()) {
          pushError(`information_gaps[${i}].question: expected non-empty string`);
          continue;
        }
        // why_needed is required (spec: every gap must say why it is needed,
        // otherwise the host cannot act on it) — missing/empty is dropped.
        if (typeof g.why_needed !== 'string' || !g.why_needed.trim()) {
          pushError(`information_gaps[${i}].why_needed: expected non-empty string`);
          continue;
        }
        if (g.suggested_source !== undefined && typeof g.suggested_source !== 'string') {
          pushError(`information_gaps[${i}].suggested_source: expected string`);
          continue;
        }
        gaps.push({
          id: `gap-${gaps.length + 1}`,
          question: (g.question as string).trim(),
          why_needed: (g.why_needed as string).trim(),
          ...(typeof g.suggested_source === 'string' ? { suggested_source: g.suggested_source } : {}),
        });
      }
    }
  }
  if (rawFlag !== undefined) {
    if (typeof rawFlag !== 'boolean') {
      pushError('gaps_block_conclusion: expected boolean');
    } else {
      block = rawFlag;
    }
  }
  return { gaps, block };
}

export function parseDecision(raw: unknown, errors: string[]): ParsedDecision {
  const before = errors.length;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('decision: missing or invalid JSON object');
    return { valid: false, conclusion: '', confidence: 'unknown', dissent: ['Decision could not be parsed; see rawText'], approvedActions: [], informationGaps: [], gapsBlockConclusion: false, gapErrors: [] };
  }
  const o = raw as Record<string, unknown>;
  const confidence = o.confidence;
  const validConfidence = ['high', 'medium', 'low'].includes(confidence as string)
    ? (confidence as 'high' | 'medium' | 'low')
    : 'unknown';
  if (validConfidence === 'unknown') errors.push('decision.confidence: expected high|medium|low');
  const conclusion = requiredText(o.conclusion, errors, 'decision.conclusion');
  const dissent = stringList(o.dissent, errors, 'decision.dissent');
  const approvedActions = parseActionItems(o.approved_actions, errors, 'decision.approved_actions');
  const valid = errors.length === before;
  // Gaps are parsed AFTER validity is fixed: gap-format problems are
  // audited via gapErrors but never flip the decision's validity.
  const gapErrors: string[] = [];
  const { gaps: informationGaps, block: gapsBlockConclusion } = parseInformationGaps(
    o.information_gaps, o.gaps_block_conclusion, (m) => gapErrors.push(`decision.${m}`),
  );
  return {
    valid,
    conclusion,
    confidence: valid ? validConfidence : 'unknown',
    dissent,
    approvedActions: valid ? approvedActions : [],
    informationGaps,
    gapsBlockConclusion,
    gapErrors,
  };
}
