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
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${context}: expected an array of action items, got ${typeof raw}`);
    return [];
  }
  const items: ActionItem[] = [];
  raw.slice(0, 50).forEach((entry, i) => {
    const prefix = `${context}[${i}]`;
    if (!entry || typeof entry !== 'object') {
      errors.push(`${prefix}: not an object, dropped`);
      return;
    }
    const o = entry as Record<string, unknown>;
    const title = typeof o.title === 'string' ? o.title.trim() : '';
    if (!title) {
      errors.push(`${prefix}: missing title, dropped`);
      return;
    }
    const owner = typeof o.owner === 'string' ? o.owner.trim() : '';
    if (!VALID_OWNERS.has(owner)) {
      errors.push(`${prefix}: invalid owner "${owner}" (must be executor|user), dropped`);
      return;
    }
    items.push({
      id: `action-${i + 1}`,
      title,
      detail: typeof o.detail === 'string' ? o.detail : '',
      owner: owner as 'executor' | 'user',
      verification: typeof o.verification === 'string' ? o.verification : '',
    });
  });
  return items;
}

export interface ParsedVerification {
  status: 'passed' | 'failed' | 'unknown';
  issues: string[];
  correctedSummary: string;
}

/** Strict verification parse. No substring guessing (R08). */
export function parseVerification(raw: unknown, errors: string[]): ParsedVerification {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('verification: missing or invalid JSON object');
    return { status: 'unknown', issues: [], correctedSummary: '' };
  }
  const o = raw as Record<string, unknown>;
  const passed = o.passed;
  if (typeof passed !== 'boolean') {
    errors.push('verification.passed: expected boolean');
    return { status: 'unknown', issues: [], correctedSummary: '' };
  }
  const issues = Array.isArray(o.issues)
    ? o.issues.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    status: passed ? 'passed' : 'failed',
    issues,
    correctedSummary: typeof o.corrected_summary === 'string' ? o.corrected_summary : '',
  };
}

export interface ParsedDecision {
  conclusion: string;
  confidence: 'high' | 'medium' | 'low' | 'unknown';
  dissent: string[];
  approvedActions: ActionItem[];
}

/** Strict decision parse. No substring guessing (R08). */
export function parseDecision(raw: unknown, errors: string[]): ParsedDecision {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('decision: missing or invalid JSON object');
    return { conclusion: '', confidence: 'unknown', dissent: [], approvedActions: [] };
  }
  const o = raw as Record<string, unknown>;
  const confidence = o.confidence;
  const validConfidence = ['high', 'medium', 'low'].includes(confidence as string)
    ? (confidence as 'high' | 'medium' | 'low')
    : 'unknown';
  if (validConfidence === 'unknown') errors.push('decision.confidence: expected high|medium|low');
  const dissent = Array.isArray(o.dissent)
    ? o.dissent.filter((x): x is string => typeof x === 'string')
    : [];
  const approvedActions = parseActionItems(o.approved_actions, errors, 'decision.approved_actions');
  return {
    conclusion: typeof o.conclusion === 'string' ? o.conclusion : '',
    confidence: validConfidence,
    dissent,
    approvedActions,
  };
}
