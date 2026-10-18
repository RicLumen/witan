import { resolveParticipants } from '../providers/factory.js';
import { BLIND_ROUND_PROMPT, CROSS_EXAM_PROMPT, DECIDER_PROMPT, DELIBERATOR_PROMPT, SUMMARIZER_PROMPT, VERIFIER_PROMPT, } from './prompts.js';
import { extractJsonBlock, normalizeActionItems, } from './output.js';
function participantPrompt(base) {
    return [DELIBERATOR_PROMPT, base].filter(Boolean).join('\n\n');
}
export async function deliberate(topic, config, opts = {}) {
    const emit = opts.onEvent ?? (() => { });
    const startedAt = new Date().toISOString();
    // 1. Resolve everyone we need, check availability.
    const needed = [...new Set([
            ...config.roles.deliberators,
            config.roles.decider,
            config.roles.summarizer,
            config.roles.verifier,
        ])];
    const resolved = await resolveParticipants(needed, config.participants, opts.createProvider);
    const degraded = resolved.filter((r) => !r.status.available)
        .map((r) => ({ id: r.id, reason: r.status.reason, detail: r.status.detail }));
    const available = new Map(resolved.filter((r) => r.status.available).map((r) => [r.id, r.provider]));
    for (const d of degraded)
        emit(`participant ${d.id} unavailable (${d.reason ?? 'unknown'}), excluded`);
    const deliberators = config.roles.deliberators
        .map((id) => ({ id, provider: available.get(id) }))
        .filter((x) => !!x.provider);
    if (deliberators.length === 0) {
        throw new Error(`No deliberators available. Unavailable: ${degraded.map((d) => `${d.id} (${d.reason})`).join(', ')}`);
    }
    const getRole = (id) => {
        const p = available.get(id);
        if (!p)
            throw new Error(`Role participant "${id}" is unavailable`);
        return p;
    };
    // 2. Rounds.
    const maxRounds = config.deliberation?.max_rounds ?? 3;
    const rounds = [];
    // Per-participant conversation state (each only sees what the protocol allows).
    const histories = new Map();
    for (let round = 1; round <= maxRounds; round++) {
        const blind = round === 1;
        emit(`round ${round}/${maxRounds}${blind ? ' (blind)' : ''}`);
        const responses = [];
        // Build the prompt for this round. Cross-exam sees the previous round's
        // responses, anonymized and excluding the participant's own text.
        const prevById = new Map((rounds.length > 0 ? rounds[rounds.length - 1].responses : []).map((r) => [r.participant, r.text]));
        // Run deliberators in parallel.
        const results = await Promise.all(deliberators.map(async ({ id, provider }) => {
            const history = histories.get(id) ?? [];
            let roundPrompt;
            if (blind) {
                roundPrompt = BLIND_ROUND_PROMPT(topic);
            }
            else {
                const others = [...prevById.entries()]
                    .filter(([pid]) => pid !== id)
                    .map(([, text], i) => ({ name: `模型${i + 1}`, text }));
                // Randomize order so position carries no identity signal.
                others.sort(() => Math.random() - 0.5);
                roundPrompt = CROSS_EXAM_PROMPT(topic, others);
            }
            const sysPrompt = participantPrompt(config.participants[id]?.system_prompt);
            const text = await provider.chat([...history, { role: 'user', content: roundPrompt }], sysPrompt);
            histories.set(id, [...history, { role: 'user', content: roundPrompt }, { role: 'assistant', content: text }]);
            return { participant: id, text };
        }));
        responses.push(...results);
        rounds.push({ round, blind, responses });
    }
    const transcript = rounds.map((r) => `## Round ${r.round}${r.blind ? ' (blind)' : ''}\n` +
        r.responses.map((x) => `### ${x.participant}\n${x.text}`).join('\n\n')).join('\n\n');
    // 3. Summarize (neutral).
    emit('summarizing');
    const summarizer = getRole(config.roles.summarizer);
    const summaryText = await summarizer.chat([{ role: 'user', content: `研讨话题：${topic}\n\n以下是完整的辩论记录：\n\n${transcript}` }], SUMMARIZER_PROMPT);
    const actionItems = normalizeActionItems(extractJsonBlock(summaryText));
    // 4. Verify.
    emit('verifying');
    const verifier = getRole(config.roles.verifier);
    const verificationText = await verifier.chat([{ role: 'user', content: `研讨话题：${topic}\n\n辩论记录：\n${transcript}\n\n待核验的总结：\n${summaryText}` }], VERIFIER_PROMPT);
    const verification = {
        passed: /核验通过/.test(verificationText),
        issues: [],
        verifiedConclusion: verificationText,
    };
    // 5. Decide.
    emit('deciding');
    const decider = getRole(config.roles.decider);
    const decisionText = await decider.chat([{ role: 'user', content: `研讨话题：${topic}\n\n辩论记录：\n${transcript}\n\n总结：\n${summaryText}\n\n核验：\n${verificationText}` }], DECIDER_PROMPT);
    const confidence = /high/i.test(decisionText) ? 'high' : /low/i.test(decisionText) ? 'low' : 'medium';
    const decision = {
        decider: config.roles.decider,
        conclusion: decisionText.slice(0, 2000),
        confidence,
        dissent: [],
    };
    return {
        topic,
        participants: deliberators.map((d) => d.id),
        degraded,
        rounds,
        summaryMarkdown: summaryText,
        verification,
        decision,
        actionItems,
        startedAt,
        finishedAt: new Date().toISOString(),
    };
}
