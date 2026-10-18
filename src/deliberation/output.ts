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
  responses: { participant: string; text: string }[];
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
  degraded: { id: string; reason?: string; detail?: string }[];
  rounds: RoundResult[];
  summaryMarkdown: string;
  verification: VerificationResult;
  decision: DecisionRecord;
  actionItems: ActionItem[];
  startedAt: string;
  finishedAt: string;
}

/** Extract the first ```json fenced block; null when absent/invalid. */
export function extractJsonBlock(text: string): unknown | null {
  const match = text.match(/```json\s*([\s\S]*?)```/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

export function normalizeActionItems(raw: unknown): ActionItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 50).map((item, i) => {
    const o = (item ?? {}) as Record<string, unknown>;
    return {
      id: `action-${i + 1}`,
      title: String(o.title ?? `行动项 ${i + 1}`),
      detail: String(o.detail ?? ''),
      owner: String(o.owner ?? 'executor'),
      verification: String(o.verification ?? ''),
    };
  });
}
