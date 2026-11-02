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
import { poolStateDisplayLabel } from '../config/pool-state.js';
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
  degraded: { id: string; reason?: string; detail?: string }[];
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

export function receiptUsageLabel(receipt: ProviderReceipt): ReceiptUsageLabel {
  if (receipt.usage.basis === 'reported') {
    if (receipt.source === 'gateway') return '网关报告';
    if (receipt.source === 'direct') return '直连报告';
    return '来源未知';
  }
  return receipt.usage.basis === 'estimated' ? '估算' : '未知';
}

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

export function receiptLabelFacts(receipt: ProviderReceipt): ReceiptLabelFacts {
  return {
    receiptUnreported: receipt.reportedModel === null,
    upstreamUnreported: receipt.upstreamReported === false,
    upstreamReportUnknown: receipt.source === 'gateway' && receipt.upstreamReported === undefined,
  };
}

function receiptNotes(receipt: ProviderReceipt): string {
  const facts = receiptLabelFacts(receipt);
  const notes: string[] = [];
  if (receipt.reportedModel !== null && receipt.reportedModel !== receipt.requestedModel) notes.push('不一致');
  if (facts.upstreamUnreported) notes.push('上游未报');
  if (facts.upstreamReportUnknown) notes.push('上游是否报告未知');
  return notes.map((note) => `（${note}）`).join('');
}

/**
 * One-line human rendering of a receipt, or null when absent.
 * Mismatch = reported model differs from requested (both present).
 * Missing usage numbers render as 未知, never zero.
 * 「回执未报」「上游未报」「上游是否报告未知」 are separate notes.
 */
export function formatReceipt(label: string, receipt?: ProviderReceipt): string | null {
  if (!receipt) return null;
  const reported = receipt.reportedModel ?? '回执未报';
  const notes = receiptNotes(receipt);
  const u = receipt.usage;
  const hops = receipt.hops && receipt.hops.length > 0 ? `；${receipt.hops.length} 跳` : '';
  if (u.basis === 'unknown') return `${label}: 请求 ${receipt.requestedModel} / 回执 ${reported}${notes}；用量未知${hops}${gatewayReportedSuffix(receipt)}`;
  const parts = [`输入 ${u.input ?? '未知'}`, `输出 ${u.output ?? '未知'}`];
  if (u.cached !== undefined) parts.push(`缓存 ${u.cached}`);
  if (u.reasoning !== undefined) parts.push(`推理 ${u.reasoning}`);
  return `${label}: 请求 ${receipt.requestedModel} / 回执 ${reported}${notes}；${parts.join(' / ')}（${receiptUsageLabel(receipt)}）${hops}${gatewayReportedSuffix(receipt)}`;
}

/** X-Magpie-Provider / X-Magpie-Model, labelled as gateway-reported. */
function gatewayReportedSuffix(receipt: ProviderReceipt): string {
  const reported = receipt.gatewayReported;
  if (!reported) return '';
  const parts: string[] = [];
  if (reported.provider) parts.push(`provider ${reported.provider}`);
  if (reported.model) parts.push(`model ${reported.model}`);
  return parts.length > 0 ? `；网关所报 ${parts.join(' / ')}` : '';
}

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
export function collectV1Receipts(result: DeliberationResult): V1ReceiptEntry[] {
  const entries: V1ReceiptEntry[] = [];
  const push = (stage: string, participant: string, receipt?: ProviderReceipt): void => {
    if (!receipt) return;
    const facts = receiptLabelFacts(receipt);
    entries.push({
      stage,
      participant,
      requestedModel: receipt.requestedModel,
      reportedModel: receipt.reportedModel,
      mismatch: receipt.reportedModel !== null && receipt.reportedModel !== receipt.requestedModel,
      usage: receipt.usage,
      usageLabel: receiptUsageLabel(receipt),
      source: receipt.source,
      ...(receipt.upstreamReported !== undefined ? { upstreamReported: receipt.upstreamReported } : {}),
      receiptUnreported: facts.receiptUnreported,
      upstreamUnreported: facts.upstreamUnreported,
      upstreamReportUnknown: facts.upstreamReportUnknown,
      ...(receipt.gatewayReported ? { gatewayReported: receipt.gatewayReported } : {}),
      ...(receipt.hops ? { hops: receipt.hops } : {}),
    });
  };
  for (const round of result.rounds) {
    for (const r of round.responses) push(`round:${round.round}`, r.participant, r.receipt);
  }
  push('summarize', result.summarizer ?? 'summarizer', result.summaryReceipt);
  push('verify', result.verification.verifier, result.verification.receipt);
  push('decide', result.decision.decidedBy, result.decision.receipt);
  return entries;
}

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
  gatewayReported?: { provider?: string; model?: string };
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
  gatewayReported?: { provider?: string; model?: string };
  hops?: ProviderReceipt['hops'];
}

/** Project the v2 attempt ledger. Missing ledger (older results) is an empty list, not fabricated rows. */
export function collectV2Receipts(usage: readonly LedgerReceiptRow[] | undefined): V2ReceiptEntry[] {
  if (!usage) return [];
  return usage.map((row) => {
    const hasReceipt = row.requestedModel !== undefined;
    const reportedModel = row.reportedModel;
    return {
      attemptId: row.attemptId,
      participant: row.provider,
      cls: row.cls,
      ...(row.requestedModel !== undefined ? { requestedModel: row.requestedModel } : {}),
      ...(reportedModel !== undefined ? { reportedModel } : {}),
      mismatch: typeof reportedModel === 'string' && row.requestedModel !== undefined && reportedModel !== row.requestedModel,
      ...(row.gatewayVisibility !== undefined ? { source: row.gatewayVisibility } : {}),
      ...(row.usageSource !== undefined ? { usageSource: row.usageSource } : {}),
      ...(row.reportedInputTokens !== undefined ? { reportedInputTokens: row.reportedInputTokens } : {}),
      ...(row.reportedOutputTokens !== undefined ? { reportedOutputTokens: row.reportedOutputTokens } : {}),
      ...(row.reportedCachedTokens !== undefined ? { reportedCachedTokens: row.reportedCachedTokens } : {}),
      ...(row.reportedReasoningTokens !== undefined ? { reportedReasoningTokens: row.reportedReasoningTokens } : {}),
      ...(row.upstreamAttempts !== undefined ? { upstreamAttempts: row.upstreamAttempts } : {}),
      ...(row.upstreamReported !== undefined ? { upstreamReported: row.upstreamReported } : {}),
      receiptUnreported: hasReceipt && (reportedModel === null || reportedModel === undefined),
      upstreamUnreported: hasReceipt && row.upstreamReported === false,
      upstreamReportUnknown: hasReceipt && row.gatewayVisibility === 'gateway' && row.upstreamReported === undefined,
      ok: row.ok,
      ...(row.gatewayReported ? { gatewayReported: row.gatewayReported } : {}),
      ...(row.hops ? { hops: row.hops } : {}),
    };
  });
}

/**
 * Human line for one ledger row that carries a receipt. Rows that failed
 * before a receipt (no requested model) are omitted. Reported token
 * fields are copied; budget estimates are not rendered as receipt usage.
 */
export function formatLedgerReceipt(row: LedgerReceiptRow): string | null {
  if (row.requestedModel === undefined) return null;
  const hasReportedNumbers = row.reportedInputTokens !== undefined
    || row.reportedOutputTokens !== undefined
    || row.reportedCachedTokens !== undefined
    || row.reportedReasoningTokens !== undefined;
  return formatReceipt(`${row.cls} ${row.provider}`, {
    requestedModel: row.requestedModel,
    reportedModel: row.reportedModel ?? null,
    usage: {
      ...(row.reportedInputTokens !== undefined ? { input: row.reportedInputTokens } : {}),
      ...(row.reportedOutputTokens !== undefined ? { output: row.reportedOutputTokens } : {}),
      ...(row.reportedCachedTokens !== undefined ? { cached: row.reportedCachedTokens } : {}),
      ...(row.reportedReasoningTokens !== undefined ? { reasoning: row.reportedReasoningTokens } : {}),
      basis: hasReportedNumbers ? 'reported' : 'unknown',
    },
    source: row.gatewayVisibility ?? 'unknown',
    ...(row.upstreamReported !== undefined ? { upstreamReported: row.upstreamReported } : {}),
    ...(row.gatewayReported ? { gatewayReported: row.gatewayReported } : {}),
    ...(row.hops ? { hops: row.hops } : {}),
  });
}

/** Observation-source label for display (S0 §Quota). */
export function poolSourceLabel(source: QuotaObservationSource | undefined): string {
  switch (source) {
    case 'manual': return '手动登记';
    case 'gateway': return '网关报告';
    case 'upstream': return '上游报告';
    default: return '来源未知';
  }
}

/**
 * One-line human rendering of a pool observation, or null when there is no
 * observation at all. Unknown remaining renders as 剩余未知, never zero and
 * never unlimited; a present remaining always carries its source and time
 * (unknown parts rendered as such, never omitted silently). Pool state
 * labels are only the loadable ones (`declared` / `unknown`). A legacy
 * `verified` string is not rendered as 「已证实」 (UAA-L07 / UAA-L08).
 * max_concurrency renders as declared, not enforced.
 */
export function formatPoolObservation(label: string, obs?: PoolObservation): string | null {
  if (!obs) return null;
  const parts: string[] = [];
  if (obs.billing_type !== undefined) parts.push(obs.billing_type === 'subscription' ? '订阅' : '按量');
  const poolLabel = poolStateDisplayLabel(obs.pool_state as string | undefined);
  if (poolLabel !== undefined) parts.push(poolLabel);
  if (obs.window !== undefined) parts.push(`窗口 ${obs.window}`);
  if (obs.reset_at !== undefined) parts.push(`重置 ${obs.reset_at}`);
  if (obs.remaining !== undefined) {
    parts.push(`剩余 ${obs.remaining}${obs.remaining_unit ? ` ${obs.remaining_unit}` : ''}`);
  } else {
    parts.push('剩余未知');
  }
  if (obs.max_concurrency !== undefined) parts.push(`声明并发上限 ${obs.max_concurrency}（未强制）`);
  const provenance = obs.remaining !== undefined
    ? `（${poolSourceLabel(obs.remaining_source)}${obs.remaining_observed_at ? `，观测于 ${obs.remaining_observed_at}` : '，观测时间未知'}）`
    : '';
  return `${label}: ${parts.join(' / ')}${provenance}`;
}

/**
 * The first ```json fence.
 * `missing`: no opening ```json, or an opening fence with no closing fence.
 * `invalid`: a fence closed, but no candidate parsed. A closing fence is
 * tried at every ```, not only the first: a ```typescript sample inside
 * a JSON string is not the end of the block. The first slice that
 * JSON.parses wins.
 */
export type JsonBlockResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'missing' | 'invalid' };

export function extractJsonBlock(text: string): JsonBlockResult {
  const open = text.indexOf('```json');
  if (open < 0) return { ok: false, reason: 'missing' };
  const contentStart = open + '```json'.length;
  let from = contentStart;
  let sawClose = false;
  while (from < text.length) {
    const fence = text.indexOf('```', from);
    if (fence < 0) break;
    sawClose = true;
    try {
      return { ok: true, value: JSON.parse(text.slice(contentStart, fence)) };
    } catch {
      from = fence + 3;
    }
  }
  return { ok: false, reason: sawClose ? 'invalid' : 'missing' };
}

/** Record a missing fence and invalid JSON as different errors. */
export function takeJsonBlock(text: string, errors: string[], what: string): unknown | null {
  const block = extractJsonBlock(text);
  if (block.ok) return block.value;
  errors.push(block.reason === 'missing'
    ? `${what}: no \`\`\`json block found`
    : `${what}: invalid JSON`);
  return null;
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
