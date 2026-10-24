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
import { validateConfig } from '../config/loader.js';
import { currentSignal, throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import type { AIProvider, ChatMessage } from '../providers/types.js';
import { getEffortDiagnostic, resolveParticipants } from '../providers/factory.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import { QuotaScheduler, QuotaExceededError } from './scheduler.js';
import {
  BLIND_ROUND_PROMPT,
  CROSS_EXAM_PROMPT,
  DECIDER_PROMPT,
  DELIBERATOR_PROMPT,
  SUMMARIZER_PROMPT,
  VERIFIER_PROMPT,
} from './prompts.js';
import {
  extractJsonBlock,
  parseSummary,
  parseDecision,
  parseVerification,
  type DecisionRecord,
  type DeliberationResult,
  type InformationGap,
  type RoundResponse,
  type RoundResult,
  type StageStatus,
  type VerificationResult,
} from './output.js';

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

interface Roster {
  deliberators: { id: string; provider: AIProvider }[];
  summarizer: { id: string; provider: AIProvider; fallback: boolean };
  verifier: { id: string; provider: AIProvider } | null;
  decider: { id: string; provider: AIProvider };
  degraded: { id: string; reason?: string; detail?: string }[];
}

function participantPrompt(base: string | undefined): string {
  return [DELIBERATOR_PROMPT, base].filter(Boolean).join('\n\n');
}

/** Fresh per-round, per-recipient alias mapping (R12). */
function anonymize(texts: { participant: string; text: string }[], excludeId: string): { name: string; text: string }[] {
  const others = texts.filter((t) => t.participant !== excludeId);
  // Fresh shuffle per call so position carries no identity signal.
  for (let i = others.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [others[i], others[j]] = [others[j], others[i]];
  }
  return others.map((t, i) => ({ name: `观点${String.fromCharCode(65 + i)}`, text: t.text }));
}

export async function deliberate(
  topic: string,
  config: WitanConfig,
  opts: DeliberationOptions = {}
): Promise<DeliberationResult> {
  validateConfig(config);
  if (typeof topic !== 'string' || !topic.trim()) throw new Error('topic must be a non-empty string');
  const signal = currentSignal(opts.signal);
  throwIfAborted(signal);
  const owned = new Set<AIProvider>();
  return withAbortSignal(signal, async () => {
    try {
      return await runDeliberation(topic, config, opts, signal, owned);
    } finally {
      const cleanup = await Promise.allSettled([...owned].map((provider) => provider.dispose?.()));
      const failures = cleanup.filter((entry) => entry.status === 'rejected');
      if (failures.length) throw new AggregateError(failures.map((entry) => entry.reason), 'Provider resource cleanup failed');
    }
  });
}

async function runDeliberation(topic: string, config: WitanConfig, opts: DeliberationOptions, signal: AbortSignal | undefined, owned: Set<AIProvider>): Promise<DeliberationResult> {
  const emit = opts.onEvent ?? (() => {});
  const scheduler = opts.scheduler ?? new QuotaScheduler();
  const startedAt = new Date().toISOString();
  const parseErrors: string[] = [];
  const stages: StageStatus[] = [];

  const quotaOf = (id: string) => ({ ...config.participants[id]?.quota, group: config.participants[id]?.quota_group });
  const call = <T>(participantId: string, fn: () => Promise<T>): Promise<T> =>
    scheduler.schedule(participantId, quotaOf(participantId), fn, signal);

  // ---- 1. Preflight: resolve everyone, determine the actual roster ----
  const needed = [...new Set([
    ...config.roles.deliberators,
    config.roles.decider,
    config.roles.summarizer,
    config.roles.verifier,
  ])];
  // reasoning_effort snapshot (runtime spec §2): collect each
  // participant's frozen diagnostic as its provider is constructed;
  // the snapshot freezes here, at run preparation, and is handed to
  // reporting surfaces only — never to protocol decisions.
  const effortDiagnostics: EffortDiagnostic[] = [];
  const seenEffort = new Set<string>();
  const collectEffort = (provider: AIProvider) => {
    const d = getEffortDiagnostic(provider);
    if (d && !seenEffort.has(d.participant)) {
      seenEffort.add(d.participant);
      effortDiagnostics.push(d);
    }
  };
  const resolved = await resolveParticipants(needed, config.participants, opts.createProvider, { signal, requireZeroTools: true, onProvider: (provider) => { owned.add(provider); collectEffort(provider); } });
  throwIfAborted(signal);
  opts.onEffortDiagnostics?.(effortDiagnostics);
  const degraded = resolved.filter((r) => !r.status.available)
    .map((r) => ({ id: r.id, reason: r.status.reason, detail: r.status.detail }));
  const available = new Map(resolved.filter((r) => r.status.available).map((r) => [r.id, r.provider]));
  for (const d of degraded) emit(`participant ${d.id} unavailable (${d.reason ?? 'unknown'}), excluded`);

  const deliberators = config.roles.deliberators
    .map((id) => ({ id, provider: available.get(id)! }))
    .filter((x) => x.provider);

  const blocked = (detail: string): DeliberationResult => ({
    topic,
    status: 'blocked',
    stages: [{ stage: 'rounds', status: 'failed', detail }],
    participants: [],
    degraded,
    rounds: [],
    summaryMarkdown: '',
    summaryStatus: 'skipped',
    verification: { status: 'skipped', verifier: '', issues: [], verifiedConclusion: '', rawText: '' },
    decision: { decider: '', decidedBy: '', conclusion: '', confidence: 'unknown', dissent: [], approvedActions: [], rawText: '' },
    actionItems: [],
    informationGaps: [],
    gapsBlockConclusion: false,
    parseErrors,
    callsMade: scheduler.callsMade,
    startedAt,
    finishedAt: new Date().toISOString(),
  });

  if (deliberators.length === 0) {
    return blocked(`No deliberators available: ${degraded.map((d) => `${d.id} (${d.reason})`).join(', ')}`);
  }

  // Special-role fallback policy (R04) — explicit, never silent.
  const deciderProvider = available.get(config.roles.decider);
  if (!deciderProvider) {
    return blocked(`Decider "${config.roles.decider}" unavailable and no fallback is configured. Reconfigure roles.`);
  }
  let summarizer = available.get(config.roles.summarizer);
  let summarizerFallback = false;
  if (!summarizer) {
    summarizer = deciderProvider; // decider covers summarization; marked below
    summarizerFallback = true;
    emit(`summarizer "${config.roles.summarizer}" unavailable, decider covers (marked as fallback)`);
  }
  const verifierProvider = available.get(config.roles.verifier);
  if (!verifierProvider) {
    emit(`verifier "${config.roles.verifier}" unavailable, verification will be marked skipped`);
  }

  const roster: Roster = {
    deliberators,
    summarizer: { id: summarizerFallback ? config.roles.decider : config.roles.summarizer, provider: summarizer, fallback: summarizerFallback },
    verifier: verifierProvider ? { id: config.roles.verifier, provider: verifierProvider } : null,
    decider: { id: config.roles.decider, provider: deciderProvider },
    degraded,
  };

  // ---- 2. Rounds (fresh request per round, per-call isolation) ----
  const maxRounds = config.deliberation?.max_rounds ?? 3;
  const rounds: RoundResult[] = [];
  let prevTexts: { participant: string; text: string }[] = [];

  for (let round = 1; round <= maxRounds; round++) {
    throwIfAborted(signal);
    const blind = round === 1;
    emit(`round ${round}/${maxRounds}${blind ? ' (blind)' : ''}`);

    const results = await Promise.all(roster.deliberators.map(async ({ id, provider }): Promise<RoundResponse> => {
      // Build the request fresh from the allowlist (R02): topic + previous
      // round's OTHER participants' responses only. No history.
      const roundPrompt = blind
        ? BLIND_ROUND_PROMPT(topic)
        : CROSS_EXAM_PROMPT(topic, anonymize(prevTexts, id));
      const messages: ChatMessage[] = [{ role: 'user', content: roundPrompt }];
      const sysPrompt = participantPrompt(config.participants[id]?.system_prompt);
      try {
        const text = await call(id, () => provider.chat(messages, sysPrompt));
        return { participant: id, ok: true, text };
      } catch (err) {
        const msg = err instanceof QuotaExceededError
          ? `quota: ${err.message}`
          : (err as Error).message?.slice(0, 300) ?? 'unknown error';
        emit(`round ${round}: ${id} failed (${msg.slice(0, 80)})`);
        return { participant: id, ok: false, error: msg };
      }
    }));

    const successes = results.filter((r) => r.ok && r.text);
    throwIfAborted(signal);
    rounds.push({ round, blind, responses: results });

    if (successes.length === 0) {
      stages.push({ stage: 'rounds', status: 'failed', detail: `round ${round}: all deliberators failed` });
      return {
        ...blocked(`All deliberators failed in round ${round}. Partial rounds preserved.`),
        status: 'blocked',
        participants: deliberators.map((d) => d.id),
        rounds,
        stages,
      };
    }
    prevTexts = successes.map((r) => ({ participant: r.participant, text: r.text! }));
  }
  stages.push({ stage: 'rounds', status: rounds.some((r) => r.responses.some((x) => !x.ok)) ? 'partial' : 'ok' });

  const transcript = rounds.map((r) =>
    `## Round ${r.round}${r.blind ? ' (blind)' : ''}\n` +
    r.responses.filter((x) => x.ok).map((x) => `### ${x.participant}\n${x.text}`).join('\n\n')
  ).join('\n\n');

  // ---- 3. Summarize ----
  throwIfAborted(signal);
  emit('summarizing');
  let summaryMarkdown = '';
  let summaryStatus: StageStatus['status'] = 'ok';
  try {
    const summaryText = await call(roster.summarizer.id, () => roster.summarizer.provider.chat(
      [{ role: 'user', content: `研讨话题：${topic}\n\n以下是完整的辩论记录：\n\n${transcript}` }],
      SUMMARIZER_PROMPT
    ));
    summaryMarkdown = summaryText;
    const rawJson = extractJsonBlock(summaryText);
    const parsed = parseSummary(rawJson, parseErrors);
    if (!parsed.valid) summaryStatus = 'partial';
  } catch (err) {
    summaryStatus = 'failed';
    parseErrors.push(`summarizer failed: ${(err as Error).message?.slice(0, 200)}`);
  }
  stages.push({
    stage: 'summarize',
    status: summaryStatus,
    detail: roster.summarizer.fallback ? `fallback: covered by ${roster.summarizer.id}` : undefined,
  });

  // ---- 4. Verify (or explicitly skip) ----
  throwIfAborted(signal);
  emit('verifying');
  let verification: VerificationResult;
  if (!roster.verifier) {
    verification = {
      status: 'skipped',
      verifier: config.roles.verifier,
      issues: [],
      verifiedConclusion: 'Verifier unavailable — summary is UNVERIFIED. Do not treat it as checked.',
      rawText: '',
    };
    stages.push({ stage: 'verify', status: 'skipped', detail: `verifier "${config.roles.verifier}" unavailable` });
  } else {
    try {
      const verificationText = await call(roster.verifier.id, () => roster.verifier!.provider.chat(
        [{ role: 'user', content: `研讨话题：${topic}\n\n辩论记录：\n${transcript}\n\n待核验的总结：\n${summaryMarkdown}` }],
        VERIFIER_PROMPT
      ));
      const parsed = parseVerification(extractJsonBlock(verificationText), parseErrors);
      verification = {
        status: parsed.status,
        verifier: roster.verifier.id,
        issues: parsed.issues,
        verifiedConclusion: parsed.correctedSummary || verificationText,
        correctedSummary: parsed.correctedSummary,
        rawText: verificationText,
      };
      stages.push({ stage: 'verify', status: parsed.status === 'passed' ? 'ok' : parsed.status === 'failed' ? 'failed' : 'unknown' });
    } catch (err) {
      verification = {
        status: 'unknown',
        verifier: roster.verifier.id,
        issues: [],
        verifiedConclusion: '',
        rawText: '',
      };
      parseErrors.push(`verifier failed: ${(err as Error).message?.slice(0, 200)}`);
      stages.push({ stage: 'verify', status: 'failed', detail: 'verifier call failed' });
    }
  }

  // ---- 5. Decide (strict JSON; actionItems = approved only) ----
  throwIfAborted(signal);
  emit('deciding');
  let decision: DecisionRecord;
  // Information gaps (spec: information-gaps): captured from the decider's
  // structured output; gap-format problems are audited separately and never
  // affect the decision's own validity (see parseDecision's gapErrors).
  let informationGaps: InformationGap[] = [];
  let gapsBlockConclusion = false;
  let decisionGapErrors: string[] = [];
  try {
    const decisionText = await call(roster.decider.id, () => roster.decider.provider.chat(
      [{
        role: 'user',
        content: `研讨话题：${topic}\n\n辩论记录：\n${transcript}\n\n总结（解析状态：${summaryStatus}）：\n${summaryMarkdown}\n\n核验状态：${verification.status}\n核验结果（必须逐条处理 issues，修正总结不能替代问题清单）：\n${JSON.stringify({ verification: {
          status: verification.status,
          issues: verification.issues,
          corrected_summary: verification.correctedSummary ?? '',
          raw_text: verification.rawText,
        } }, null, 2)}`,
      }],
      DECIDER_PROMPT
    ));
    const parsed = parseDecision(extractJsonBlock(decisionText), parseErrors);
    decision = {
      decider: config.roles.decider,
      decidedBy: roster.decider.id,
      conclusion: parsed.conclusion,
      confidence: parsed.confidence,
      dissent: parsed.dissent,
      approvedActions: parsed.approvedActions,
      rawText: decisionText,
    };
    informationGaps = parsed.informationGaps;
    gapsBlockConclusion = parsed.gapsBlockConclusion;
    decisionGapErrors = parsed.gapErrors;
    stages.push({
      stage: 'decide',
      status: parsed.valid ? 'ok' : 'partial',
      detail: gapsBlockConclusion ? 'conclusion blocked by information gaps' : undefined,
    });
  } catch (err) {
    decision = {
      decider: config.roles.decider,
      decidedBy: roster.decider.id,
      conclusion: '',
      confidence: 'unknown',
      dissent: [],
      approvedActions: [],
      rawText: '',
    };
    parseErrors.push(`decider failed: ${(err as Error).message?.slice(0, 200)}`);
    stages.push({ stage: 'decide', status: 'failed' });
  }

  const failedStages = stages.filter((s) => s.status === 'failed' || s.status === 'unknown');
  throwIfAborted(signal);
  const partialStages = stages.filter((s) => s.status === 'partial' || s.status === 'skipped');

  return {
    topic,
    status: failedStages.length > 0 || partialStages.length > 0 || parseErrors.length > 0 || gapsBlockConclusion ? 'partial' : 'completed',
    stages,
    participants: deliberators.map((d) => d.id),
    degraded,
    rounds,
    summaryMarkdown,
    summaryStatus,
    verification,
    decision,
    // R07: ONLY decider-approved actions. Never the summarizer draft.
    // A conclusion blocked by information gaps yields no actions either.
    actionItems: parseErrors.length === 0 && verification.status !== 'unknown' && !gapsBlockConclusion ? decision.approvedActions : [],
    informationGaps,
    gapsBlockConclusion,
    // Gap-format problems are appended here, AFTER status/actionItems were
    // computed from the decision's own parseErrors: they are audited, but
    // must not downgrade the decision or zero its actions.
    parseErrors: [...parseErrors, ...decisionGapErrors],
    callsMade: scheduler.callsMade,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}
