/**
 * The deliberation protocol:
 *
 *   Round 1 (blind) → Rounds 2..N (cross-examination) → summarize → verify → decide
 *
 * Isolation contract (R02): every round's request is built FRESH from an
 * explicit allowlist — the topic plus (from round 2 on) the immediately
 * previous round, including the recipient's own previous reply so "what
 * did you change" is grounded. No conversation history is carried over,
 * and nothing older than that round is included.
 *
 * Anonymity scope (R12): each deliberator gets one anonymous tag for the
 * whole run (观点A/B/…, shuffled once at start and restored from the
 * checkpoint). Cross-exam, later rounds, and the summarizer/verifier/decider
 * transcript all use those tags. The id→label map is only on the result
 * (and the checkpoint, so resume does not reshuffle). This is pseudonymity
 * against label bias, not strong anonymity — writing style can still leak
 * identity.
 *
 * Checkpoint & resume (item 4, slice 1): phase-boundary checkpoints
 * (preflight, each round, summarize, verify) plus a memory-only
 * pending accumulator for the in-progress stage. Restored outputs
 * are never re-issued; missing calls are re-issued with views frozen
 * at round start. See docs/protocols/checkpoint-resume.md.
 *
 * Failure model (R03/R04): every model call is isolated. A failed call
 * degrades that participant for that call; a round needs ≥1 success.
 * Special roles degrade explicitly: verifier absent → verification skipped
 * (marked, never faked); summarizer absent → decider covers (marked as
 * fallback); decider absent → structured block before any spend.
 */
import { DEFAULT_MAX_ROUNDS, type ParticipantConfig, type SubscriptionQuota, type WitanConfig } from '../config/types.js';
import { validateConfig } from '../config/loader.js';
import { effectiveQuota } from '../config/pool-state.js';
import { abortable, currentSignal, throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import { CallTimeoutError, resolveCallTimeoutMs } from '../providers/deadline.js';
import type { AIProvider, ChatMessage, ProviderCallOptions } from '../providers/types.js';
import { GenerationCallError, IncompleteGenerationError } from '../providers/api/stop-reason.js';
import { createProvider, getEffortDiagnostic, resolveParticipants } from '../providers/factory.js';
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
  takeJsonBlock,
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
import {
  checkResumedConnectionBinding, projectFrozenParticipant, ResumeRefusedError, validateCheckpoint, validateV1CheckpointState,
  type Checkpoint, type FrozenParticipant, type PendingCallDocs, type PendingStage, type V1FrozenRoster,
} from './checkpoint.js';
import type { EvidenceCapability } from '../admission/evidence.js';
import { isAdmissibleProvider } from '../admission/evidence.js';
import { verifyCallDocs } from '../admission/manifest.js';
import { SecurityFailure } from '../admission/security.js';
import { callWithReceipt, type ProviderReceipt } from '../providers/types.js';

/** Receipt of a truncated completion, if this failure carried one. The text stays off the record. */
function failureReceipt(err: unknown): ProviderReceipt | undefined {
  if (err instanceof IncompleteGenerationError || err instanceof GenerationCallError) return err.receipt;
  return undefined;
}

export type { DeliberationResult };

export interface DeliberationOptions {
  onEvent?: (event: string) => void;
  /** Override provider creation (testing, custom transports). */
  createProvider?: (id: string, cfg: ParticipantConfig) => AIProvider;
  /**
   * Restricted-read evidence per participant id (spec §8), produced by the
   * verification flow. Absent evidence fails CLI admission (fail-closed);
   * tool-free transports do not need it.
   */
  evidenceByParticipant?: Record<string, EvidenceCapability>;
  /**
   * Per-call docs supplier for restricted-read providers (slice 1 engine
   * integration): called with (participantId, phase) before each provider
   * call; a non-empty return is passed as restrictedRead.docs on that
   * call. Absent/empty leaves prompts unchanged (a configured provider
   * still sandboxes, with an empty docs dir). Phases: 'deliberate',
   * 'summarize', 'verify', 'decide'. Restored calls are never re-issued,
   * so the supplier is only consulted for fresh calls.
   */
  restrictedReadDocs?: (participantId: string, phase: string) => { name: string; content: string }[] | undefined;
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
  /**
   * Checkpoint resume (spec: checkpoint-resume, slice 1). When set,
   * restore this checkpoint instead of starting fresh. The checkpoint
   * is authoritative: topic, rounds and roles come from it. A
   * caller-supplied scheduler owns its own seeding (JobManager builds
   * it with initialCallsMade); only an engine-built scheduler seeds
   * from resumeFrom.calls_made.
   */
  resumeFrom?: Checkpoint;
  /** Job id for checkpoint emission; required with onCheckpoint. */
  checkpointJobId?: string;
  /**
   * Synchronous sink, called at each completed phase boundary (MCP
   * jobs only; CLI one-shots omit it and never checkpoint). A sink
   * failure propagates and fails the run (fail-stop, never silent).
   */
  onCheckpoint?: (cp: Checkpoint) => void;
  /**
   * Mutable holder for the in-flight pending accumulator (memory
   * only, never written at boundaries). Slice 3's shutdown flush
   * reads it to build a pause checkpoint.
   */
  pendingHolder?: { current: PendingStage | undefined };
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

/** 0 → 观点A, 25 → 观点Z, 26 → 观点AA. */
function anonymousLabel(index: number): string {
  let n = index + 1;
  let suffix = '';
  while (n > 0) {
    n -= 1;
    suffix = String.fromCharCode(65 + (n % 26)) + suffix;
    n = Math.floor(n / 26);
  }
  return `观点${suffix}`;
}

/** One shuffle for the whole run. The same id keeps the same tag everywhere models look. */
function assignAnonymousLabels(ids: string[]): Record<string, string> {
  const order = [...ids];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  const labels: Record<string, string> = {};
  order.forEach((id, i) => { labels[id] = anonymousLabel(i); });
  return labels;
}

export async function deliberate(
  topic: string,
  config: WitanConfig,
  opts: DeliberationOptions = {}
): Promise<DeliberationResult> {
  validateConfig(config);
  if (!topic.trim()) throw new Error('topic must be a non-empty string');
  // Run-level cancel scope (round-2 item 4): a security failure aborts
  // the whole run, cancelling in-flight sibling calls (their abortable
  // wrappers reject; queued calls never dispatch) instead of letting
  // them complete after the run already died. The outer signal is
  // forwarded into the controller so shutdown pauses still propagate.
  const outer = currentSignal(opts.signal);
  throwIfAborted(outer);
  const runController = new AbortController();
  if (outer) outer.addEventListener('abort', () => runController.abort(outer.reason), { once: true });
  const signal = runController.signal;
  const owned = new Set<AIProvider>();
  return withAbortSignal(signal, async () => {
    try {
      return await runDeliberation(topic, config, opts, signal, owned);
    } catch (err) {
      if (err instanceof SecurityFailure) runController.abort();
      throw err;
    } finally {
      const cleanup = await Promise.allSettled([...owned].map((provider) => provider.dispose?.()));
      const failures = cleanup.filter((entry) => entry.status === 'rejected');
      if (failures.length) throw new AggregateError(failures.map((entry) => entry.reason), 'Provider resource cleanup failed');
    }
  });
}

async function runDeliberation(topic: string, config: WitanConfig, opts: DeliberationOptions, signal: AbortSignal, owned: Set<AIProvider>): Promise<DeliberationResult> {
  const emit = opts.onEvent ?? (() => {});

  // ---- 0. Resume validation ----
  // The checkpoint is the run's identity on resume: topic, rounds and
  // roles come from it, never from the caller's fresh arguments.
  const resume = opts.resumeFrom ? validateCheckpoint(opts.resumeFrom) : undefined;
  if (resume && resume.protocol !== 'v1') {
    throw new Error(`checkpoint: resume supports protocol v1 only (got ${resume.protocol})`);
  }
  if (resume && opts.checkpointJobId !== undefined && opts.checkpointJobId !== resume.job_id) {
    throw new Error('checkpoint: checkpointJobId does not match resumeFrom.job_id');
  }
  if (resume && topic !== resume.topic) {
    throw new Error('checkpoint: topic does not match resumeFrom.topic');
  }
  if (resume?.security_failed) {
    throw new Error('checkpoint: run carries a security-failure terminal marker; refusing resume (permanently unresumable)');
  }
  const effectiveTopic = resume ? resume.topic : topic;
  const maxRounds = resume ? resume.max_rounds : (config.deliberation?.max_rounds ?? DEFAULT_MAX_ROUNDS);
  const roles = resume
    ? { deliberators: resume.roles.deliberators, decider: resume.roles.decider, summarizer: resume.roles.summarizer, verifier: resume.roles.verifier }
    : config.roles;
  // A caller-supplied scheduler owns its own seeding (JobManager builds
  // it with initialCallsMade); only an engine-built scheduler seeds here.
  const scheduler = opts.scheduler ?? new QuotaScheduler(200, undefined, resume ? { initialCallsMade: resume.calls_made } : {});

  // Restored engine state (fresh runs start empty).
  const restored = resume ? validateV1CheckpointState(resume.state, resume.phase, resume.max_rounds) : undefined;
  const startedAt = restored?.startedAt ?? new Date().toISOString();
  const parseErrors: string[] = restored ? [...restored.parseErrors] : [];
  // Stable for the run. Restored when the checkpoint has it; otherwise
  // assigned once the roster is known (legacy checkpoints have no map).
  let participantLabels: Record<string, string> = restored?.participantLabels
    ? { ...restored.participantLabels }
    : {};
  const stages: StageStatus[] = restored ? [...restored.stages] : [];
  const rounds: RoundResult[] = restored ? [...restored.rounds] : [];
  let summaryMarkdown = restored?.summaryMarkdown ?? '';
  let summaryStatus: StageStatus['status'] = restored?.summaryStatus ?? 'skipped';
  let summaryReceipt: ProviderReceipt | undefined = restored?.summaryReceipt;
  let verification: VerificationResult | null = restored?.verification ?? null;
  let degraded: { id: string; reason?: string; detail?: string }[] = restored ? [...restored.degraded] : [];
  let prevTexts: { participant: string; text: string }[] = [];
  if (restored && restored.rounds.length > 0) {
    const last = restored.rounds[restored.rounds.length - 1];
    prevTexts = last.responses.filter((r) => r.ok && r.text).map((r) => ({ participant: r.participant, text: r.text! }));
  }
  let effortDiagnostics: EffortDiagnostic[] = resume?.runtime_metadata ? [...resume.runtime_metadata] : [];

  // In-flight restricted-read call docs (spec §6): captured at publish
  // time via onCallSnapshot, frozen into pendingHolder.current for the
  // pause flush, verified on resume for re-issued calls. Keyed by
  // participant id (one in-flight call per participant per phase).
  const inFlightCallDocs = new Map<string, PendingCallDocs>();
  // Gate-verified docs for resumed re-issues: the gate calls the supplier
  // once for verification; the re-issued call reuses exactly those docs
  // instead of calling the supplier a second time (which could return
  // different docs and defeat the verification).
  const resumeVerifiedDocs = new Map<string, { name: string; content: string }[]>();
  const syncCallDocs = (): void => {
    const cur = opts.pendingHolder?.current;
    if (!cur) return;
    const docs = Object.fromEntries(inFlightCallDocs);
    if (Object.keys(docs).length > 0) cur.callDocs = docs;
    else delete cur.callDocs;
  };
  // Resume gate (spec §6): before any call of the phase is scheduled,
  // re-issued calls with frozen docs must verify the supplier's docs
  // against them. Throws ResumeRefusedError refusing resume; the
  // checkpoint is untouched. No frozen entry means the call was never
  // issued (fresh call) — no gate. A restricted provider is one with a
  // binding; others skip. The snapshot's participant × phase must match
  // this call ('unknown' is the pre-fix legacy value and skips the phase
  // check, but the docs check still applies).
  const verifyResumeCallDocs = (participantId: string, phase: string, provider: AIProvider, frozen: PendingCallDocs | undefined): void => {
    if (!frozen) return;
    const binding = provider.restrictedReadBinding?.();
    if (!binding) return;
    if (frozen.snapshot.participantId !== participantId) {
      throw new ResumeRefusedError(`checkpoint: frozen call docs for participant "${frozen.snapshot.participantId}" do not belong to "${participantId}"; refusing resume`);
    }
    // Round-3 item 5: 'unknown' is a legacy wildcard ONLY for
    // pre-fix empty-docs snapshots (empty manifest + unknown phase).
    // A non-empty snapshot with phase rewritten to 'unknown' must be
    // refused — otherwise the stage binding is bypassable by editing
    // one field.
    const isLegacyUnknown = frozen.snapshot.phase === 'unknown' && frozen.manifest.entries.length === 0;
    if (!isLegacyUnknown && frozen.snapshot.phase !== phase) {
      throw new ResumeRefusedError(`checkpoint: frozen call docs phase "${frozen.snapshot.phase}" does not match current phase "${phase}"; refusing resume`);
    }
    const fresh = opts.restrictedReadDocs?.(participantId, phase) ?? [];
    const check = verifyCallDocs(frozen.snapshot, frozen.manifest, fresh);
    if (!check.ok) {
      throw new ResumeRefusedError(`checkpoint: frozen call docs mismatch for participant "${participantId}" on resume (${check.reason}); refusing resume`);
    }
    resumeVerifiedDocs.set(`${phase}:${participantId}`, fresh);
  };

  // Frozen participant lookup (resume only): request config comes from
  // the checkpoint, never from current config. Credentials are the
  // sole exception and are resolved fresh at rebuild time.
  const frozenById = new Map<string, FrozenParticipant>();
  if (resume) {
    for (const p of resume.frozen_roster.participants) frozenById.set(p.id, p);
  }
  const cfgOf = (id: string): { system_prompt?: string; quota?: SubscriptionQuota; quota_group?: string } | undefined =>
    (resume ? frozenById.get(id) : config.participants[id]) as
      | { system_prompt?: string; quota?: SubscriptionQuota; quota_group?: string }
      | undefined;

  const blocked = (detail: string): DeliberationResult => ({
    topic: effectiveTopic,
    status: 'blocked',
    stages: [{ stage: 'rounds', status: 'failed', detail }],
    participants: [],
    summarizer: roles.summarizer,
    degraded,
    rounds: [],
    summaryMarkdown: '',
    summaryStatus: 'skipped',
    verification: { status: 'skipped', verifier: '', issues: [], verifiedConclusion: '', rawText: '' },
    decision: { decider: '', decidedBy: '', conclusion: '', confidence: 'unknown', dissent: [], approvedActions: [], rawText: '' },
    actionItems: [],
    informationGaps: [],
    gapsBlockConclusion: false,
    participantLabels,
    parseErrors,
    callsMade: scheduler.callsMade,
    startedAt,
    finishedAt: new Date().toISOString(),
  });

  // ---- 1. Preflight (fresh) or frozen-roster rebuild (resume) ----
  let roster: Roster;
  let frozenRoster: V1FrozenRoster;
  if (resume) {
    frozenRoster = resume.frozen_roster;
    if (frozenRoster.participants.some((p) => p.base_url_auth_stripped)) {
      throw new ResumeRefusedError('checkpoint: frozen base_url carried embedded auth; refusing resume');
    }
    // Pre-scheduling credential boundary: a frozen participant whose
    // credential no longer resolves must refuse the whole resume
    // BEFORE any call is scheduled (never charge first, fail later).
    const create: (id: string, cfg: ParticipantConfig, requestedEffort?: string) => AIProvider =
      opts.createProvider ?? createProvider;
    const providers = new Map<string, AIProvider>();
    for (const p of frozenRoster.participants) {
      const current = config.participants[p.id];
      if (!current) {
        throw new ResumeRefusedError(`checkpoint: participant "${p.id}" is no longer configured; refusing resume`);
      }
      if (p.had_credential && (current.api_key === undefined || current.api_key === '')) {
        throw new ResumeRefusedError(`checkpoint: credential for participant "${p.id}" no longer resolves; refusing resume`);
      }
      if (p.restricted_read && !current.restricted_read) {
        throw new ResumeRefusedError(`checkpoint: restricted_read for participant "${p.id}" is no longer configured; refusing resume`);
      }
      // Gateway binding gate (round-2 fix): the frozen connection
      // name must still be the current one, and the frozen connection
      // identity must match the current declarations — an endpoint /
      // profile / scheme / credential switch refuses resume instead of
      // silently re-pointing the run at a different backend.
      if (p.transport === 'gateway') {
        if (p.connection === undefined || p.connection !== current.connection) {
          throw new ResumeRefusedError(`checkpoint: gateway participant "${p.id}" connection changed or missing; refusing resume`);
        }
        const binding = checkResumedConnectionBinding(p, config.connections, config.auth);
        if (!binding.ok) {
          throw new ResumeRefusedError(`checkpoint: connection binding changed for participant "${p.id}" (${binding.reason}); refusing resume`);
        }
      }
      const cfg: ParticipantConfig = {
        transport: p.transport,
        model: p.model,
        base_url: p.base_url,
        reasoning_effort: p.reasoning_effort,
        system_prompt: p.system_prompt,
        quota: p.quota,
        quota_group: p.quota_group,
        free_tier: p.free_tier,
        // Frozen sandbox directories govern. The proxy is the current
        // connection endpoint (ephemeral, like credentials), never a
        // proxy_url frozen inside restricted_read.
        connection: p.transport === 'gateway' ? p.connection : (current.connection ?? p.connection),
        restricted_read: p.restricted_read ? {
          ...(p.restricted_read.home_dir !== undefined ? { home_dir: p.restricted_read.home_dir } : {}),
          ...(p.restricted_read.cover_dirs !== undefined ? { cover_dirs: p.restricted_read.cover_dirs } : {}),
          ...(p.restricted_read.keep_dirs !== undefined ? { keep_dirs: p.restricted_read.keep_dirs } : {}),
        } : undefined,
        api_key: current.api_key,
      };
      const provider = create(p.id, cfg, p.reasoning_effort);
      owned.add(provider);
      // Gateway admission reads local credential state, not the network.
      // An inadmissible credential refuses the resume before any call
      // (same boundary as a missing api_key). Other transports are not
      // re-probed: a post-crash outage must not change the roster.
      if (p.transport === 'gateway') {
        const status = await provider.checkAvailability();
        if (!status.available) {
          throw new ResumeRefusedError(`checkpoint: gateway participant "${p.id}" is not admissible (${status.detail ?? status.reason ?? 'no_auth'}); refusing resume`);
        }
      }
      providers.set(p.id, provider);
    }
    // Spec §6 resume gate: re-verify evidence for every frozen-roster
    // participant against the rebuilt provider BEFORE any scheduling.
    // The checkpoint itself is not current evidence (a pause-period
    // binary/config change invalidates it); caller-supplied evidence
    // only. A failure refuses the whole resume, checkpoint untouched.
    for (const p of frozenRoster.participants) {
      const provider = providers.get(p.id)!;
      const verdict = isAdmissibleProvider(provider, opts.evidenceByParticipant?.[p.id]);
      if (!verdict.verified) {
        throw new ResumeRefusedError(`checkpoint: restricted-read evidence re-verification failed for participant "${p.id}" on resume; refusing resume (${verdict.detail ?? verdict.reason ?? 'evidence'})`);
      }
    }
    const getP = (id: string): AIProvider => {
      const pr = providers.get(id);
      if (!pr) throw new Error(`checkpoint: frozen roster is missing provider for "${id}"`);
      return pr;
    };
    roster = {
      deliberators: frozenRoster.deliberators.map((id) => ({ id, provider: getP(id) })),
      summarizer: { id: frozenRoster.summarizer, provider: getP(frozenRoster.summarizer), fallback: frozenRoster.summarizerFallback },
      verifier: frozenRoster.verifier ? { id: frozenRoster.verifier, provider: getP(frozenRoster.verifier) } : null,
      decider: { id: frozenRoster.decider, provider: getP(frozenRoster.decider) },
      degraded: [...degraded],
    };
    opts.onEffortDiagnostics?.(effortDiagnostics);
  } else {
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
    const seenEffort = new Set<string>();
    const collectEffort = (provider: AIProvider) => {
      const d = getEffortDiagnostic(provider);
      if (d && !seenEffort.has(d.participant)) {
        seenEffort.add(d.participant);
        effortDiagnostics.push(d);
      }
    };
    const resolved = await resolveParticipants(needed, config.participants, opts.createProvider, { signal, requireRestrictedRead: true, evidenceByParticipant: opts.evidenceByParticipant, onProvider: (provider) => { owned.add(provider); collectEffort(provider); } });
    throwIfAborted(signal);
    opts.onEffortDiagnostics?.(effortDiagnostics);
    degraded = resolved.filter((r) => !r.status.available)
      .map((r) => ({ id: r.id, reason: r.status.reason, detail: r.status.detail }));
    const available = new Map(resolved.filter((r) => r.status.available).map((r) => [r.id, r.provider]));
    for (const d of degraded) emit(`participant ${d.id} unavailable (${d.reason ?? 'unknown'}), excluded`);

    const freshDeliberators = config.roles.deliberators
      .map((id) => ({ id, provider: available.get(id)! }))
      .filter((x) => x.provider);

    if (freshDeliberators.length === 0) {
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

    roster = {
      deliberators: freshDeliberators,
      summarizer: { id: summarizerFallback ? config.roles.decider : config.roles.summarizer, provider: summarizer, fallback: summarizerFallback },
      verifier: verifierProvider ? { id: config.roles.verifier, provider: verifierProvider } : null,
      decider: { id: config.roles.decider, provider: deciderProvider },
      degraded,
    };

    // Frozen roster: explicit projection only — api_key never copied,
    // URL-embedded auth stripped with a flag (resume refuses it).
    const frozenParticipants: FrozenParticipant[] = [];
    const seenFrozen = new Set<string>();
    for (const id of [...roster.deliberators.map((d) => d.id), roster.summarizer.id, ...(roster.verifier ? [roster.verifier.id] : []), roster.decider.id]) {
      if (seenFrozen.has(id)) continue;
      seenFrozen.add(id);
      frozenParticipants.push(projectFrozenParticipant(id, config.participants[id], config.connections, config.auth));
    }
    frozenRoster = {
      deliberators: roster.deliberators.map((d) => d.id),
      decider: roster.decider.id,
      summarizer: roster.summarizer.id,
      summarizerFallback: roster.summarizer.fallback,
      verifier: roster.verifier ? roster.verifier.id : null,
      degraded: [...degraded],
      participants: frozenParticipants,
    };
    participantLabels = assignAnonymousLabels(roster.deliberators.map((d) => d.id));
    emitCheckpointFor('preflight');
  }

  const deliberatorIds = roster.deliberators.map((d) => d.id);
  if (!deliberatorIds.every((id) => participantLabels[id])) {
    participantLabels = assignAnonymousLabels(deliberatorIds);
  }
  const labelOf = (id: string): string => {
    const label = participantLabels[id];
    if (!label) throw new Error(`deliberation: no anonymous label for ${id}`);
    return label;
  };
  const anonymizedView = (texts: { participant: string; text: string }[], recipientId: string): { name: string; text: string; own: boolean }[] =>
    texts
      .map((t) => ({ name: labelOf(t.participant), text: t.text, own: t.participant === recipientId }))
      .sort((a, b) => (a.own !== b.own ? (a.own ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const quotaOf = (id: string) => {
    if (resume) {
      const frozen = frozenById.get(id);
      return { ...frozen?.quota, group: frozen?.quota_group };
    }
    const participant = config.participants[id];
    const conn = participant?.connection ? config.connections?.[participant.connection] : undefined;
    return { ...effectiveQuota(participant, conn), group: participant?.quota_group };
  };
  // Current config, not the frozen roster: a deadline is operational,
  // like a credential, and resume should pick up a corrected value.
  const timeoutOf = (id: string): number => {
    const participant = config.participants[id];
    const connection = participant?.connection ? config.connections?.[participant.connection] : undefined;
    return resolveCallTimeoutMs(participant?.call_timeout_ms, connection?.call_timeout_ms);
  };
  // Every v1 call has a deadline, including CLI transports and gateway.
  // The deadline aborts the provider signal and rejects even if the
  // provider ignores the signal. A timeout is a failed attempt; it does
  // not abort the run. A run-level abort still skips recordPending.
  const call = <T>(participantId: string, fn: () => Promise<T>): Promise<T> => {
    const timeoutMs = timeoutOf(participantId);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new CallTimeoutError(timeoutMs)), timeoutMs);
    const combined = AbortSignal.any([signal, deadline.signal]);
    // Watch the combined signal, not only the call deadline: a run abort
    // (max_duration, shutdown) must reject even when the provider ignores
    // its signal and keeps the schedule promise pending.
    return abortable(
      scheduler.schedule(participantId, quotaOf(participantId), () => withAbortSignal(combined, fn), combined),
      combined,
    ).finally(() => clearTimeout(timer));
  };
  const readSummary = (text: string) => {
    const raw = takeJsonBlock(text, parseErrors, 'summarizer');
    return raw === null ? { valid: false, conclusion: '', candidates: [] } : parseSummary(raw, parseErrors);
  };
  const readVerification = (text: string) => {
    const raw = takeJsonBlock(text, parseErrors, 'verifier');
    return raw === null
      ? { valid: false as const, status: 'unknown' as const, issues: ['Verification could not be parsed; see rawText'], correctedSummary: '' }
      : parseVerification(raw, parseErrors);
  };
  const readDecision = (text: string) => {
    const raw = takeJsonBlock(text, parseErrors, 'decider');
    return raw === null
      ? { valid: false, conclusion: '', confidence: 'unknown' as const, dissent: ['Decision could not be parsed; see rawText'], approvedActions: [], informationGaps: [] as InformationGap[], gapsBlockConclusion: false, gapErrors: [] as string[] }
      : parseDecision(raw, parseErrors);
  };
  /** Restricted-read docs for one call. The phase ALWAYS travels with the
   * docs (possibly empty), so a restricted provider binds every call's
   * snapshot to participant × phase — empty-docs calls no longer fall
   * back to phase 'unknown'. Direct providers ignore these options. */
  // Docs for a call: gate-verified resumed docs win over a fresh supplier
  // call (single supplier invocation per re-issued call); otherwise the
  // supplier is consulted fresh. The capture callback freezes the call's
  // published snapshot+manifest into the in-flight map for the pause
  // flush. A call with no supplier and no verified docs passes empty docs.
  const chatOptions = (id: string, phase: string): ProviderCallOptions => {
    const verified = resumeVerifiedDocs.get(`${phase}:${id}`);
    const docs = verified ?? opts.restrictedReadDocs?.(id, phase) ?? [];
    const options: ProviderCallOptions = {
      restrictedRead: { docs, phase },
      onCallSnapshot: (snap) => { inFlightCallDocs.set(id, snap); syncCallDocs(); },
    };
    return options;
  };

  function emitCheckpointFor(phase: string): void {
    if (!opts.onCheckpoint || !opts.checkpointJobId) return;
    opts.onCheckpoint({
      schema_version: 1,
      job_id: opts.checkpointJobId,
      protocol: 'v1',
      phase,
      state: {
        rounds: rounds.map((r) => ({ ...r, responses: r.responses.map((x) => ({ ...x })) })),
        summaryMarkdown,
        summaryStatus,
        summaryReceipt,
        verification: verification ? { ...verification, issues: [...verification.issues] } : null,
        stages: stages.map((s) => ({ ...s })),
        parseErrors: [...parseErrors],
        degraded: degraded.map((d) => ({ ...d })),
        startedAt,
        participantLabels: { ...participantLabels },
      },
      calls_made: scheduler.callsMade,
      topic: effectiveTopic,
      max_rounds: maxRounds,
      roles: { deliberators: [...roles.deliberators], decider: roles.decider, summarizer: roles.summarizer, verifier: roles.verifier },
      frozen_roster: frozenRoster,
      runtime_metadata: effortDiagnostics.length > 0 ? [...effortDiagnostics] : undefined,
      updated_at: new Date().toISOString(),
    });
  }

  // A phase boundary settles every in-flight call of the previous phase:
  // clear the map so a stale entry can never pollute the next phase's
  // pending record. In-round settles are deleted per participant by
  // recordPending instead (the round's pending record stays live).
  const setPending = (p: PendingStage | undefined): void => {
    inFlightCallDocs.clear();
    // Round-2 item 6: gate-verified docs are per-phase. A new phase must
    // never reuse the previous phase's verified docs (a later round's
    // supplier call could legitimately return different docs).
    resumeVerifiedDocs.clear();
    if (opts.pendingHolder) opts.pendingHolder.current = p;
  };

  // ---- 2. Rounds (fresh request per round, per-call isolation) ----
  const completedRounds = !resume ? 0
    : resume.phase === 'preflight' ? 0
    : resume.phase.startsWith('round:') ? Number(resume.phase.slice('round:'.length))
    : maxRounds;
  for (let round = completedRounds + 1; round <= maxRounds; round++) {
    throwIfAborted(signal);
    const blind = round === 1;
    emit(`round ${round}/${maxRounds}${blind ? ' (blind)' : ''}`);
    const roundPending = resume?.pending?.phase === `round:${round}` ? resume.pending : undefined;
    // Anonymized views frozen once per round (P2-5): re-issues reuse
    // them verbatim instead of re-shuffling. Blind rounds need none.
    const views: Record<string, { name: string; text: string }[]> | undefined = blind
      ? undefined
      : (roundPending?.views ?? Object.fromEntries(roster.deliberators.map(({ id }) => [id, anonymizedView(prevTexts, id)])));
    setPending({
      phase: `round:${round}`,
      responses: { ...(roundPending?.responses ?? {}) },
      views,
    });
    // Round-2 item 3 carry-over: a resumed round's unsettled frozen
    // entries survive into this round's in-flight map, so a second pause
    // before they are re-issued still flushes them (instead of dropping
    // the constraint and treating them as never-issued on the next
    // resume). Settled entries are excluded: their calls are restored,
    // never re-issued. Re-issued calls overwrite their carried entry at
    // capture; settled calls delete it (recordPending).
    if (roundPending?.callDocs) {
      for (const [id, entry] of Object.entries(roundPending.callDocs)) {
        if (!roundPending.responses?.[id]) inFlightCallDocs.set(id, entry);
      }
      syncCallDocs();
    }
    const recordPending = (id: string, resp: { ok: boolean; text?: string; error?: string; receipt?: ProviderReceipt }): void => {
      const cur = opts.pendingHolder?.current;
      if (cur && cur.phase === `round:${round}`) {
        cur.responses = { ...(cur.responses ?? {}), [id]: resp };
      }
      // Settled: drop the in-flight entry so it cannot leak into a
      // later phase's pending record. (Abort-cancelled calls skip
      // recordPending, so their entries survive for the pause flush.)
      inFlightCallDocs.delete(id);
      syncCallDocs();
    };

    // Spec §6 resume gate, run BEFORE any call of this round is
    // scheduled: re-issued calls with frozen docs verify the supplier's
    // docs against them. A mismatch refuses the whole resume while no
    // call has been dispatched yet.
    for (const { id, provider } of roster.deliberators) {
      if (!roundPending?.responses?.[id]) {
        verifyResumeCallDocs(id, 'deliberate', provider, roundPending?.callDocs?.[id]);
      }
    }

    const results = await Promise.all(roster.deliberators.map(async ({ id, provider }): Promise<RoundResponse> => {
      // A pending-recorded call is restored, never re-issued (no charge).
      const pendingResp = roundPending?.responses?.[id];
      if (pendingResp) {
        return {
          participant: id, ok: pendingResp.ok, text: pendingResp.text, error: pendingResp.error,
          ...(pendingResp.receipt ? { receipt: pendingResp.receipt } : {}),
        };
      }
      // Build the request fresh from the allowlist (R02): topic + previous
      // round's OTHER participants' responses only. No history.
      const roundPrompt = blind
        ? BLIND_ROUND_PROMPT(effectiveTopic)
        : CROSS_EXAM_PROMPT(effectiveTopic, views![id] ?? anonymizedView(prevTexts, id));
      const messages: ChatMessage[] = [{ role: 'user', content: roundPrompt }];
      const sysPrompt = participantPrompt(cfgOf(id)?.system_prompt);
      try {
        // S1: the attempt goes through callWithReceipt so the settling
        // attempt's receipt lands on the round record (v1 keeps one
        // receipt per stage, not every scheduler re-dispatch).
        let receipt: ProviderReceipt | undefined;
        const text = await call(id, async () => {
          const reply = await callWithReceipt(provider, messages, sysPrompt, chatOptions(id, 'deliberate'));
          receipt = reply.receipt;
          return reply.text;
        });
        recordPending(id, { ok: true, text, ...(receipt ? { receipt } : {}) });
        return { participant: id, ok: true, text, ...(receipt ? { receipt } : {}) };
      } catch (err) {
        // Security failures are run-fatal, never a degraded participant:
        // rethrow so the run aborts instead of recording a failure.
        if (err instanceof SecurityFailure) throw err;
        const msg = err instanceof QuotaExceededError
          ? `quota: ${err.message}`
          : (err as Error).message?.slice(0, 300) ?? 'unknown error';
        const receipt = failureReceipt(err);
        const failed = { ok: false as const, error: msg, ...(receipt ? { receipt } : {}) };
        // An abort-cancelled call is NOT a settled failure: never record it.
        if (!signal.aborted) recordPending(id, failed);
        emit(`round ${round}: ${id} failed (${msg.slice(0, 80)})`);
        return { participant: id, ...failed };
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
        participants: roster.deliberators.map((d) => d.id),
        rounds,
        stages,
      };
    }
    prevTexts = successes.map((r) => ({ participant: r.participant, text: r.text! }));
    emitCheckpointFor(`round:${round}`);
  }
  // The post-loop 'rounds' entry covers every round, including restored
  // ones. Which checkpoints already carry it depends on WHEN they were
  // written, not on whether the loop ran: a round:max_rounds checkpoint
  // is written inside the loop, before this entry exists, so a
  // full-restore resume must still compute it from the restored rounds
  // (a failed round would otherwise vanish and a partial run would
  // report completed). A summarize/verify checkpoint already carries
  // the entry, so re-pushing there would duplicate it. Membership, not
  // loop execution, is the correct condition.
  if (!stages.some((s) => s.stage === 'rounds')) {
    stages.push({ stage: 'rounds', status: rounds.some((r) => r.responses.some((x) => !x.ok)) ? 'partial' : 'ok' });
  }

  const transcript = rounds.map((r) =>
    `## Round ${r.round}${r.blind ? ' (blind)' : ''}\n` +
    r.responses.filter((x) => x.ok).map((x) => `### ${labelOf(x.participant)}\n${x.text}`).join('\n\n')
  ).join('\n\n');

  // ---- 3. Summarize ----
  throwIfAborted(signal);
  const summarizeSkipped = resume && (resume.phase === 'summarize' || resume.phase === 'verify');
  if (!summarizeSkipped) {
    emit('summarizing');
    const sumPending = resume?.pending?.phase === 'summarize' ? resume.pending : undefined;
    setPending(undefined);
    if (sumPending?.result) {
      if (sumPending.result.ok) {
        summaryMarkdown = sumPending.result.output;
        summaryReceipt = sumPending.result.receipt;
        const parsed = readSummary(summaryMarkdown);
        summaryStatus = parsed.valid ? 'ok' : 'partial';
      } else {
        summaryMarkdown = '';
        summaryReceipt = sumPending.result.receipt;
        summaryStatus = 'failed';
        parseErrors.push(`summarizer failed: ${sumPending.result.error}`);
      }
    } else {
      summaryStatus = 'ok';
      // Spec §6 resume gate (see the round gate above): a re-issued
      // summarize call with frozen docs verifies before dispatch.
      verifyResumeCallDocs(roster.summarizer.id, 'summarize', roster.summarizer.provider, sumPending?.callDocs?.[roster.summarizer.id]);
      try {
        let receipt: ProviderReceipt | undefined;
        const summaryText = await call(roster.summarizer.id, async () => {
          const reply = await callWithReceipt(roster.summarizer.provider,
            [{ role: 'user', content: `研讨话题：${effectiveTopic}\n\n以下是完整的辩论记录：\n\n${transcript}` }],
            SUMMARIZER_PROMPT,
            chatOptions(roster.summarizer.id, 'summarize')
          );
          receipt = reply.receipt;
          return reply.text;
        });
        setPending({ phase: 'summarize', result: { ok: true, output: summaryText, ...(receipt ? { receipt } : {}) } });
        summaryReceipt = receipt;
        summaryMarkdown = summaryText;
        const parsed = readSummary(summaryText);
        if (!parsed.valid) summaryStatus = 'partial';
      } catch (err) {
        // Abort-cancel is NOT a settled failure: rethrow before recording
        // anything, or resume would treat a cancelled call as failed and
        // skip re-issuing it (and a boundary checkpoint would claim the
        // stage completed). Security failures likewise abort the run.
        if (signal.aborted) throw err;
        if (err instanceof SecurityFailure) throw err;
        const msg = (err as Error).message?.slice(0, 200) ?? 'unknown error';
        const receipt = failureReceipt(err);
        setPending({ phase: 'summarize', result: { ok: false, error: msg, ...(receipt ? { receipt } : {}) } });
        summaryReceipt = receipt;
        summaryMarkdown = '';
        summaryStatus = 'failed';
        parseErrors.push(`summarizer failed: ${msg}`);
      }
    }
    stages.push({
      stage: 'summarize',
      status: summaryStatus,
      detail: roster.summarizer.fallback ? `fallback: covered by ${roster.summarizer.id}` : undefined,
    });
    emitCheckpointFor('summarize');
  }

  // ---- 4. Verify (or explicitly skip) ----
  throwIfAborted(signal);
  const verifySkipped = resume && resume.phase === 'verify';
  if (!verifySkipped) {
    emit('verifying');
    const verPending = resume?.pending?.phase === 'verify' ? resume.pending : undefined;
    setPending(undefined);
    if (!roster.verifier) {
      verification = {
        status: 'skipped',
        verifier: roles.verifier,
        issues: [],
        verifiedConclusion: 'Verifier unavailable — summary is UNVERIFIED. Do not treat it as checked.',
        rawText: '',
      };
      stages.push({ stage: 'verify', status: 'skipped', detail: `verifier "${roles.verifier}" unavailable` });
    } else if (verPending?.result) {
      if (verPending.result.ok) {
        const parsed = readVerification(verPending.result.output);
        verification = {
          status: parsed.status,
          verifier: roster.verifier.id,
          issues: parsed.issues,
          verifiedConclusion: parsed.correctedSummary || verPending.result.output,
          correctedSummary: parsed.correctedSummary,
          rawText: verPending.result.output,
          ...(verPending.result.receipt ? { receipt: verPending.result.receipt } : {}),
        };
        stages.push({ stage: 'verify', status: parsed.status === 'passed' ? 'ok' : parsed.status === 'failed' ? 'failed' : 'unknown' });
      } else {
        verification = {
          status: 'unknown',
          verifier: roster.verifier.id,
          issues: [],
          verifiedConclusion: '',
          rawText: '',
          ...(verPending.result.receipt ? { receipt: verPending.result.receipt } : {}),
        };
        parseErrors.push(`verifier failed: ${verPending.result.error}`);
        stages.push({ stage: 'verify', status: 'failed', detail: 'verifier call failed' });
      }
    } else {
      // Spec §6 resume gate (see the round gate above).
      verifyResumeCallDocs(roster.verifier.id, 'verify', roster.verifier.provider, verPending?.callDocs?.[roster.verifier.id]);
      try {
        let receipt: ProviderReceipt | undefined;
        const verificationText = await call(roster.verifier.id, async () => {
          const reply = await callWithReceipt(roster.verifier!.provider,
            [{ role: 'user', content: `研讨话题：${effectiveTopic}\n\n辩论记录：\n${transcript}\n\n待核验的总结：\n${summaryMarkdown}` }],
            VERIFIER_PROMPT,
            chatOptions(roster.verifier!.id, 'verify')
          );
          receipt = reply.receipt;
          return reply.text;
        });
        setPending({ phase: 'verify', result: { ok: true, output: verificationText, ...(receipt ? { receipt } : {}) } });
        const parsed = readVerification(verificationText);
        verification = {
          status: parsed.status,
          verifier: roster.verifier.id,
          issues: parsed.issues,
          verifiedConclusion: parsed.correctedSummary || verificationText,
          correctedSummary: parsed.correctedSummary,
          rawText: verificationText,
          ...(receipt ? { receipt } : {}),
        };
        stages.push({ stage: 'verify', status: parsed.status === 'passed' ? 'ok' : parsed.status === 'failed' ? 'failed' : 'unknown' });
      } catch (err) {
        if (signal.aborted) throw err;
        if (err instanceof SecurityFailure) throw err;
        const msg = (err as Error).message?.slice(0, 200) ?? 'unknown error';
        const receipt = failureReceipt(err);
        setPending({ phase: 'verify', result: { ok: false, error: msg, ...(receipt ? { receipt } : {}) } });
        verification = {
          status: 'unknown',
          verifier: roster.verifier.id,
          issues: [],
          verifiedConclusion: '',
          rawText: '',
          ...(receipt ? { receipt } : {}),
        };
        parseErrors.push(`verifier failed: ${msg}`);
        stages.push({ stage: 'verify', status: 'failed', detail: 'verifier call failed' });
      }
    }
    emitCheckpointFor('verify');
  }

  // ---- 5. Decide (strict JSON; actionItems = approved only) ----
  throwIfAborted(signal);
  emit('deciding');
  let decision: DecisionRecord;
  let decisionValid = false;
  // Information gaps (spec: information-gaps): captured from the decider's
  // structured output; gap-format problems are audited separately and never
  // affect the decision's own validity (see parseDecision's gapErrors).
  let informationGaps: InformationGap[] = [];
  let gapsBlockConclusion = false;
  let decisionGapErrors: string[] = [];
  const decPending = resume?.pending?.phase === 'decide' ? resume.pending : undefined;
  setPending(undefined);
  let decisionText: string | undefined;
  let decisionError: string | undefined;
  let decisionReceipt: ProviderReceipt | undefined;
  if (decPending?.result) {
    if (decPending.result.ok) {
      decisionText = decPending.result.output;
      decisionReceipt = decPending.result.receipt;
    } else {
      decisionError = decPending.result.error;
      decisionReceipt = decPending.result.receipt;
    }
  } else {
    // Spec §6 resume gate (see the round gate above).
    verifyResumeCallDocs(roster.decider.id, 'decide', roster.decider.provider, decPending?.callDocs?.[roster.decider.id]);
    try {
      decisionText = await call(roster.decider.id, async () => {
        const reply = await callWithReceipt(roster.decider.provider,
          [{
            role: 'user',
            content: `研讨话题：${effectiveTopic}\n\n辩论记录：\n${transcript}\n\n总结（解析状态：${summaryStatus}）：\n${summaryMarkdown}\n\n核验状态：${verification?.status}\n核验结果（必须逐条处理 issues，修正总结不能替代问题清单）：\n${JSON.stringify({ verification: {
              status: verification?.status,
              issues: verification?.issues ?? [],
              corrected_summary: verification?.correctedSummary ?? '',
              raw_text: verification?.rawText ?? '',
            } }, null, 2)}`,
          }],
          DECIDER_PROMPT,
          chatOptions(roster.decider.id, 'decide')
        );
        decisionReceipt = reply.receipt;
        return reply.text;
      });
      setPending({ phase: 'decide', result: { ok: true, output: decisionText, ...(decisionReceipt ? { receipt: decisionReceipt } : {}) } });
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof SecurityFailure) throw err;
      decisionError = (err as Error).message?.slice(0, 200) ?? 'unknown error';
      decisionReceipt = failureReceipt(err);
      setPending({ phase: 'decide', result: { ok: false, error: decisionError, ...(decisionReceipt ? { receipt: decisionReceipt } : {}) } });
    }
  }
  if (decisionText !== undefined) {
    const parsed = readDecision(decisionText);
    decisionValid = parsed.valid;
    decision = {
      decider: roles.decider,
      decidedBy: roster.decider.id,
      conclusion: parsed.conclusion,
      confidence: parsed.confidence,
      dissent: parsed.dissent,
      approvedActions: parsed.approvedActions,
      rawText: decisionText,
      ...(decisionReceipt ? { receipt: decisionReceipt } : {}),
    };
    informationGaps = parsed.informationGaps;
    gapsBlockConclusion = parsed.gapsBlockConclusion;
    decisionGapErrors = parsed.gapErrors;
    stages.push({
      stage: 'decide',
      status: parsed.valid ? 'ok' : 'partial',
      detail: gapsBlockConclusion ? 'conclusion blocked by information gaps' : undefined,
    });
  } else {
    decision = {
      decider: roles.decider,
      decidedBy: roster.decider.id,
      conclusion: '',
      confidence: 'unknown',
      dissent: [],
      approvedActions: [],
      rawText: '',
      ...(decisionReceipt ? { receipt: decisionReceipt } : {}),
    };
    parseErrors.push(`decider failed: ${decisionError}`);
    stages.push({ stage: 'decide', status: 'failed' });
  }

  const failedStages = stages.filter((s) => s.status === 'failed' || s.status === 'unknown');
  throwIfAborted(signal);
  const partialStages = stages.filter((s) => s.status === 'partial' || s.status === 'skipped');
  if (!verification) {
    throw new Error('checkpoint: internal error: verification missing at decide');
  }

  return {
    topic: effectiveTopic,
    status: failedStages.length > 0 || partialStages.length > 0 || parseErrors.length > 0 || gapsBlockConclusion ? 'partial' : 'completed',
    stages,
    participants: roster.deliberators.map((d) => d.id),
    summarizer: roster.summarizer.id,
    degraded,
    rounds,
    summaryMarkdown,
    summaryStatus,
    summaryReceipt,
    verification,
    decision,
    // R07: ONLY decider-approved actions. Never the summarizer draft.
    // Clearing depends on the decider's own parse and on verifier unknown
    // (or a gaps block). A summarizer format failure stays in parseErrors
    // and keeps the run partial, but it does not zero a parsed decision.
    actionItems: decisionValid && verification.status !== 'unknown' && !gapsBlockConclusion ? decision.approvedActions : [],
    participantLabels,
    informationGaps,
    gapsBlockConclusion,
    // Gap-format problems are appended here, after status and actionItems.
    // They are audited, but must not downgrade the decision or zero its actions.
    parseErrors: [...parseErrors, ...decisionGapErrors],
    callsMade: scheduler.callsMade,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}
