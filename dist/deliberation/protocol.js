import { validateConfig } from '../config/loader.js';
import { currentSignal, throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import { createProvider, getEffortDiagnostic, resolveParticipants } from '../providers/factory.js';
import { QuotaScheduler, QuotaExceededError } from './scheduler.js';
import { BLIND_ROUND_PROMPT, CROSS_EXAM_PROMPT, DECIDER_PROMPT, DELIBERATOR_PROMPT, SUMMARIZER_PROMPT, VERIFIER_PROMPT, } from './prompts.js';
import { extractJsonBlock, parseSummary, parseDecision, parseVerification, } from './output.js';
import { projectFrozenParticipant, validateCheckpoint, validateV1CheckpointState, } from './checkpoint.js';
function participantPrompt(base) {
    return [DELIBERATOR_PROMPT, base].filter(Boolean).join('\n\n');
}
/** Fresh per-round, per-recipient alias mapping (R12). */
function anonymize(texts, excludeId) {
    const others = texts.filter((t) => t.participant !== excludeId);
    // Fresh shuffle per call so position carries no identity signal.
    for (let i = others.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [others[i], others[j]] = [others[j], others[i]];
    }
    return others.map((t, i) => ({ name: `观点${String.fromCharCode(65 + i)}`, text: t.text }));
}
export async function deliberate(topic, config, opts = {}) {
    validateConfig(config);
    if (typeof topic !== 'string' || !topic.trim())
        throw new Error('topic must be a non-empty string');
    const signal = currentSignal(opts.signal);
    throwIfAborted(signal);
    const owned = new Set();
    return withAbortSignal(signal, async () => {
        try {
            return await runDeliberation(topic, config, opts, signal, owned);
        }
        finally {
            const cleanup = await Promise.allSettled([...owned].map((provider) => provider.dispose?.()));
            const failures = cleanup.filter((entry) => entry.status === 'rejected');
            if (failures.length)
                throw new AggregateError(failures.map((entry) => entry.reason), 'Provider resource cleanup failed');
        }
    });
}
async function runDeliberation(topic, config, opts, signal, owned) {
    const emit = opts.onEvent ?? (() => { });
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
    const effectiveTopic = resume ? resume.topic : topic;
    const maxRounds = resume ? resume.max_rounds : (config.deliberation?.max_rounds ?? 3);
    const roles = resume
        ? { deliberators: resume.roles.deliberators, decider: resume.roles.decider, summarizer: resume.roles.summarizer, verifier: resume.roles.verifier }
        : config.roles;
    // A caller-supplied scheduler owns its own seeding (JobManager builds
    // it with initialCallsMade); only an engine-built scheduler seeds here.
    const scheduler = opts.scheduler ?? new QuotaScheduler(200, undefined, resume ? { initialCallsMade: resume.calls_made } : {});
    // Restored engine state (fresh runs start empty).
    const restored = resume ? validateV1CheckpointState(resume.state, resume.phase, resume.max_rounds) : undefined;
    const startedAt = restored?.startedAt ?? new Date().toISOString();
    const parseErrors = restored ? [...restored.parseErrors] : [];
    const stages = restored ? [...restored.stages] : [];
    const rounds = restored ? [...restored.rounds] : [];
    let summaryMarkdown = restored?.summaryMarkdown ?? '';
    let summaryStatus = restored?.summaryStatus ?? 'skipped';
    let verification = restored?.verification ?? null;
    let degraded = restored ? [...restored.degraded] : [];
    let prevTexts = [];
    if (restored && restored.rounds.length > 0) {
        const last = restored.rounds[restored.rounds.length - 1];
        prevTexts = last.responses.filter((r) => r.ok && r.text).map((r) => ({ participant: r.participant, text: r.text }));
    }
    let effortDiagnostics = resume?.runtime_metadata ? [...resume.runtime_metadata] : [];
    // Frozen participant lookup (resume only): request config comes from
    // the checkpoint, never from current config. Credentials are the
    // sole exception and are resolved fresh at rebuild time.
    const frozenById = new Map();
    if (resume) {
        for (const p of resume.frozen_roster.participants)
            frozenById.set(p.id, p);
    }
    const cfgOf = (id) => (resume ? frozenById.get(id) : config.participants[id]);
    const blocked = (detail) => ({
        topic: effectiveTopic,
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
    // ---- 1. Preflight (fresh) or frozen-roster rebuild (resume) ----
    let roster;
    let frozenRoster;
    if (resume) {
        frozenRoster = resume.frozen_roster;
        // v1 invariant (validation already enforces it for protocol v1;
        // the shared FrozenRoster type leaves these optional for v2):
        // a v1 roster always carries the summarizer seat + fallback flag.
        if (frozenRoster.summarizer === undefined || frozenRoster.summarizerFallback === undefined) {
            throw new Error('checkpoint: v1 frozen roster is missing the summarizer seat; refusing resume');
        }
        if (frozenRoster.participants.some((p) => p.base_url_auth_stripped)) {
            throw new Error('checkpoint: frozen base_url carried embedded auth; refusing resume');
        }
        // Pre-scheduling credential boundary: a frozen participant whose
        // credential no longer resolves must refuse the whole resume
        // BEFORE any call is scheduled (never charge first, fail later).
        const create = opts.createProvider ?? createProvider;
        const providers = new Map();
        for (const p of frozenRoster.participants) {
            const current = config.participants[p.id];
            if (!current) {
                throw new Error(`checkpoint: participant "${p.id}" is no longer configured; refusing resume`);
            }
            if (p.had_credential && (current.api_key === undefined || current.api_key === '')) {
                throw new Error(`checkpoint: credential for participant "${p.id}" no longer resolves; refusing resume`);
            }
            const cfg = {
                transport: p.transport,
                model: p.model,
                base_url: p.base_url,
                reasoning_effort: p.reasoning_effort,
                system_prompt: p.system_prompt,
                quota: p.quota,
                quota_group: p.quota_group,
                free_tier: p.free_tier,
                api_key: current.api_key,
            };
            const provider = create(p.id, cfg, p.reasoning_effort);
            owned.add(provider);
            providers.set(p.id, provider);
        }
        const getP = (id) => {
            const pr = providers.get(id);
            if (!pr)
                throw new Error(`checkpoint: frozen roster is missing provider for "${id}"`);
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
    }
    else {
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
        const seenEffort = new Set();
        const collectEffort = (provider) => {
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
        for (const d of degraded)
            emit(`participant ${d.id} unavailable (${d.reason ?? 'unknown'}), excluded`);
        const freshDeliberators = config.roles.deliberators
            .map((id) => ({ id, provider: available.get(id) }))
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
        const frozenParticipants = [];
        const seenFrozen = new Set();
        for (const id of [...roster.deliberators.map((d) => d.id), roster.summarizer.id, ...(roster.verifier ? [roster.verifier.id] : []), roster.decider.id]) {
            if (seenFrozen.has(id))
                continue;
            seenFrozen.add(id);
            frozenParticipants.push(projectFrozenParticipant(id, config.participants[id]));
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
        emitCheckpointFor('preflight');
    }
    const quotaOf = (id) => ({ ...cfgOf(id)?.quota, group: cfgOf(id)?.quota_group });
    const call = (participantId, fn) => scheduler.schedule(participantId, quotaOf(participantId), fn, signal);
    /** Restricted-read docs for one call: supplier result, or undefined (prompts unchanged). */
    const chatOptions = (id, phase) => {
        const docs = opts.restrictedReadDocs?.(id, phase);
        return docs && docs.length > 0 ? { restrictedRead: { docs } } : undefined;
    };
    function emitCheckpointFor(phase) {
        if (!opts.onCheckpoint || !opts.checkpointJobId)
            return;
        opts.onCheckpoint({
            schema_version: 1,
            job_id: opts.checkpointJobId,
            protocol: 'v1',
            phase,
            state: {
                rounds: rounds.map((r) => ({ ...r, responses: r.responses.map((x) => ({ ...x })) })),
                summaryMarkdown,
                summaryStatus,
                verification: verification ? { ...verification, issues: [...verification.issues] } : null,
                stages: stages.map((s) => ({ ...s })),
                parseErrors: [...parseErrors],
                degraded: degraded.map((d) => ({ ...d })),
                startedAt,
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
    const setPending = (p) => {
        if (opts.pendingHolder)
            opts.pendingHolder.current = p;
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
        const views = blind
            ? undefined
            : (roundPending?.views ?? Object.fromEntries(roster.deliberators.map(({ id }) => [id, anonymize(prevTexts, id)])));
        setPending({
            phase: `round:${round}`,
            responses: { ...(roundPending?.responses ?? {}) },
            views,
        });
        const recordPending = (id, resp) => {
            const cur = opts.pendingHolder?.current;
            if (cur && cur.phase === `round:${round}`) {
                cur.responses = { ...(cur.responses ?? {}), [id]: resp };
            }
        };
        const results = await Promise.all(roster.deliberators.map(async ({ id, provider }) => {
            // A pending-recorded call is restored, never re-issued (no charge).
            const pendingResp = roundPending?.responses?.[id];
            if (pendingResp) {
                return { participant: id, ok: pendingResp.ok, text: pendingResp.text, error: pendingResp.error };
            }
            // Build the request fresh from the allowlist (R02): topic + previous
            // round's OTHER participants' responses only. No history.
            const roundPrompt = blind
                ? BLIND_ROUND_PROMPT(effectiveTopic)
                : CROSS_EXAM_PROMPT(effectiveTopic, views[id] ?? anonymize(prevTexts, id));
            const messages = [{ role: 'user', content: roundPrompt }];
            const sysPrompt = participantPrompt(cfgOf(id)?.system_prompt);
            try {
                const text = await call(id, () => provider.chat(messages, sysPrompt, chatOptions(id, 'deliberate')));
                recordPending(id, { ok: true, text });
                return { participant: id, ok: true, text };
            }
            catch (err) {
                const msg = err instanceof QuotaExceededError
                    ? `quota: ${err.message}`
                    : err.message?.slice(0, 300) ?? 'unknown error';
                // An abort-cancelled call is NOT a settled failure: never record it.
                if (!signal?.aborted)
                    recordPending(id, { ok: false, error: msg });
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
                participants: roster.deliberators.map((d) => d.id),
                rounds,
                stages,
            };
        }
        prevTexts = successes.map((r) => ({ participant: r.participant, text: r.text }));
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
    const transcript = rounds.map((r) => `## Round ${r.round}${r.blind ? ' (blind)' : ''}\n` +
        r.responses.filter((x) => x.ok).map((x) => `### ${x.participant}\n${x.text}`).join('\n\n')).join('\n\n');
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
                const parsed = parseSummary(extractJsonBlock(summaryMarkdown), parseErrors);
                summaryStatus = parsed.valid ? 'ok' : 'partial';
            }
            else {
                summaryMarkdown = '';
                summaryStatus = 'failed';
                parseErrors.push(`summarizer failed: ${sumPending.result.error}`);
            }
        }
        else {
            summaryStatus = 'ok';
            try {
                const summaryText = await call(roster.summarizer.id, () => roster.summarizer.provider.chat([{ role: 'user', content: `研讨话题：${effectiveTopic}\n\n以下是完整的辩论记录：\n\n${transcript}` }], SUMMARIZER_PROMPT, chatOptions(roster.summarizer.id, 'summarize')));
                setPending({ phase: 'summarize', result: { ok: true, output: summaryText } });
                summaryMarkdown = summaryText;
                const rawJson = extractJsonBlock(summaryText);
                const parsed = parseSummary(rawJson, parseErrors);
                if (!parsed.valid)
                    summaryStatus = 'partial';
            }
            catch (err) {
                // Abort-cancel is NOT a settled failure: rethrow before recording
                // anything, or resume would treat a cancelled call as failed and
                // skip re-issuing it (and a boundary checkpoint would claim the
                // stage completed).
                if (signal?.aborted)
                    throw err;
                const msg = err.message?.slice(0, 200) ?? 'unknown error';
                setPending({ phase: 'summarize', result: { ok: false, error: msg } });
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
        }
        else if (verPending?.result) {
            if (verPending.result.ok) {
                const parsed = parseVerification(extractJsonBlock(verPending.result.output), parseErrors);
                verification = {
                    status: parsed.status,
                    verifier: roster.verifier.id,
                    issues: parsed.issues,
                    verifiedConclusion: parsed.correctedSummary || verPending.result.output,
                    correctedSummary: parsed.correctedSummary,
                    rawText: verPending.result.output,
                };
                stages.push({ stage: 'verify', status: parsed.status === 'passed' ? 'ok' : parsed.status === 'failed' ? 'failed' : 'unknown' });
            }
            else {
                verification = {
                    status: 'unknown',
                    verifier: roster.verifier.id,
                    issues: [],
                    verifiedConclusion: '',
                    rawText: '',
                };
                parseErrors.push(`verifier failed: ${verPending.result.error}`);
                stages.push({ stage: 'verify', status: 'failed', detail: 'verifier call failed' });
            }
        }
        else {
            try {
                const verificationText = await call(roster.verifier.id, () => roster.verifier.provider.chat([{ role: 'user', content: `研讨话题：${effectiveTopic}\n\n辩论记录：\n${transcript}\n\n待核验的总结：\n${summaryMarkdown}` }], VERIFIER_PROMPT, chatOptions(roster.verifier.id, 'verify')));
                setPending({ phase: 'verify', result: { ok: true, output: verificationText } });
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
            }
            catch (err) {
                if (signal?.aborted)
                    throw err;
                const msg = err.message?.slice(0, 200) ?? 'unknown error';
                setPending({ phase: 'verify', result: { ok: false, error: msg } });
                verification = {
                    status: 'unknown',
                    verifier: roster.verifier.id,
                    issues: [],
                    verifiedConclusion: '',
                    rawText: '',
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
    let decision;
    // Information gaps (spec: information-gaps): captured from the decider's
    // structured output; gap-format problems are audited separately and never
    // affect the decision's own validity (see parseDecision's gapErrors).
    let informationGaps = [];
    let gapsBlockConclusion = false;
    let decisionGapErrors = [];
    const decPending = resume?.pending?.phase === 'decide' ? resume.pending : undefined;
    setPending(undefined);
    let decisionText;
    let decisionError;
    if (decPending?.result) {
        if (decPending.result.ok)
            decisionText = decPending.result.output;
        else
            decisionError = decPending.result.error;
    }
    else {
        try {
            decisionText = await call(roster.decider.id, () => roster.decider.provider.chat([{
                    role: 'user',
                    content: `研讨话题：${effectiveTopic}\n\n辩论记录：\n${transcript}\n\n总结（解析状态：${summaryStatus}）：\n${summaryMarkdown}\n\n核验状态：${verification?.status}\n核验结果（必须逐条处理 issues，修正总结不能替代问题清单）：\n${JSON.stringify({ verification: {
                            status: verification?.status,
                            issues: verification?.issues ?? [],
                            corrected_summary: verification?.correctedSummary ?? '',
                            raw_text: verification?.rawText ?? '',
                        } }, null, 2)}`,
                }], DECIDER_PROMPT, chatOptions(roster.decider.id, 'decide')));
            setPending({ phase: 'decide', result: { ok: true, output: decisionText } });
        }
        catch (err) {
            if (signal?.aborted)
                throw err;
            decisionError = err.message?.slice(0, 200) ?? 'unknown error';
            setPending({ phase: 'decide', result: { ok: false, error: decisionError } });
        }
    }
    if (decisionText !== undefined) {
        const parsed = parseDecision(extractJsonBlock(decisionText), parseErrors);
        decision = {
            decider: roles.decider,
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
    }
    else {
        decision = {
            decider: roles.decider,
            decidedBy: roster.decider.id,
            conclusion: '',
            confidence: 'unknown',
            dissent: [],
            approvedActions: [],
            rawText: '',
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
