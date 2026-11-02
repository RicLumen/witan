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
import { poolStateDisplayLabel } from '../config/pool-state.js';
export function receiptUsageLabel(receipt) {
    if (receipt.usage.basis === 'reported') {
        if (receipt.source === 'gateway')
            return '网关报告';
        if (receipt.source === 'direct')
            return '直连报告';
        return '来源未知';
    }
    return receipt.usage.basis === 'estimated' ? '估算' : '未知';
}
export function receiptLabelFacts(receipt) {
    return {
        receiptUnreported: receipt.reportedModel === null,
        upstreamUnreported: receipt.upstreamReported === false,
        upstreamReportUnknown: receipt.source === 'gateway' && receipt.upstreamReported === undefined,
    };
}
function receiptNotes(receipt) {
    const facts = receiptLabelFacts(receipt);
    const notes = [];
    if (receipt.reportedModel !== null && receipt.reportedModel !== receipt.requestedModel)
        notes.push('不一致');
    if (facts.upstreamUnreported)
        notes.push('上游未报');
    if (facts.upstreamReportUnknown)
        notes.push('上游是否报告未知');
    return notes.map((note) => `（${note}）`).join('');
}
/**
 * One-line human rendering of a receipt, or null when absent.
 * Mismatch = reported model differs from requested (both present).
 * Missing usage numbers render as 未知, never zero.
 * 「回执未报」「上游未报」「上游是否报告未知」 are separate notes.
 */
export function formatReceipt(label, receipt) {
    if (!receipt)
        return null;
    const reported = receipt.reportedModel ?? '回执未报';
    const notes = receiptNotes(receipt);
    const u = receipt.usage;
    const hops = receipt.hops && receipt.hops.length > 0 ? `；${receipt.hops.length} 跳` : '';
    if (u.basis === 'unknown')
        return `${label}: 请求 ${receipt.requestedModel} / 回执 ${reported}${notes}；用量未知${hops}${gatewayReportedSuffix(receipt)}`;
    const parts = [`输入 ${u.input ?? '未知'}`, `输出 ${u.output ?? '未知'}`];
    if (u.cached !== undefined)
        parts.push(`缓存 ${u.cached}`);
    if (u.reasoning !== undefined)
        parts.push(`推理 ${u.reasoning}`);
    return `${label}: 请求 ${receipt.requestedModel} / 回执 ${reported}${notes}；${parts.join(' / ')}（${receiptUsageLabel(receipt)}）${hops}${gatewayReportedSuffix(receipt)}`;
}
/** X-Magpie-Provider / X-Magpie-Model, labelled as gateway-reported. */
function gatewayReportedSuffix(receipt) {
    const reported = receipt.gatewayReported;
    if (!reported)
        return '';
    const parts = [];
    if (reported.provider)
        parts.push(`provider ${reported.provider}`);
    if (reported.model)
        parts.push(`model ${reported.model}`);
    return parts.length > 0 ? `；网关所报 ${parts.join(' / ')}` : '';
}
/** Structured receipt ledger for a v1 result (MCP projection input). */
export function collectV1Receipts(result) {
    const entries = [];
    const push = (stage, participant, receipt) => {
        if (!receipt)
            return;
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
        for (const r of round.responses)
            push(`round:${round.round}`, r.participant, r.receipt);
    }
    push('summarize', result.summarizer ?? 'summarizer', result.summaryReceipt);
    push('verify', result.verification.verifier, result.verification.receipt);
    push('decide', result.decision.decidedBy, result.decision.receipt);
    return entries;
}
/** Project the v2 attempt ledger. Missing ledger (older results) is an empty list, not fabricated rows. */
export function collectV2Receipts(usage) {
    if (!usage)
        return [];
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
export function formatLedgerReceipt(row) {
    if (row.requestedModel === undefined)
        return null;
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
export function poolSourceLabel(source) {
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
export function formatPoolObservation(label, obs) {
    if (!obs)
        return null;
    const parts = [];
    if (obs.billing_type !== undefined)
        parts.push(obs.billing_type === 'subscription' ? '订阅' : '按量');
    const poolLabel = poolStateDisplayLabel(obs.pool_state);
    if (poolLabel !== undefined)
        parts.push(poolLabel);
    if (obs.window !== undefined)
        parts.push(`窗口 ${obs.window}`);
    if (obs.reset_at !== undefined)
        parts.push(`重置 ${obs.reset_at}`);
    if (obs.remaining !== undefined) {
        parts.push(`剩余 ${obs.remaining}${obs.remaining_unit ? ` ${obs.remaining_unit}` : ''}`);
    }
    else {
        parts.push('剩余未知');
    }
    if (obs.max_concurrency !== undefined)
        parts.push(`声明并发上限 ${obs.max_concurrency}（未强制）`);
    const provenance = obs.remaining !== undefined
        ? `（${poolSourceLabel(obs.remaining_source)}${obs.remaining_observed_at ? `，观测于 ${obs.remaining_observed_at}` : '，观测时间未知'}）`
        : '';
    return `${label}: ${parts.join(' / ')}${provenance}`;
}
export function extractJsonBlock(text) {
    const open = text.indexOf('```json');
    if (open < 0)
        return { ok: false, reason: 'missing' };
    const contentStart = open + '```json'.length;
    let from = contentStart;
    let sawClose = false;
    while (from < text.length) {
        const fence = text.indexOf('```', from);
        if (fence < 0)
            break;
        sawClose = true;
        try {
            return { ok: true, value: JSON.parse(text.slice(contentStart, fence)) };
        }
        catch {
            from = fence + 3;
        }
    }
    return { ok: false, reason: sawClose ? 'invalid' : 'missing' };
}
/** Record a missing fence and invalid JSON as different errors. */
export function takeJsonBlock(text, errors, what) {
    const block = extractJsonBlock(text);
    if (block.ok)
        return block.value;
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
export function parseActionItems(raw, errors, context) {
    if (!Array.isArray(raw)) {
        errors.push(`${context}: expected an array of action items, got ${typeof raw}`);
        return [];
    }
    if (raw.length > 50) {
        errors.push(`${context}: exceeds maximum of 50 action items (${raw.length})`);
        return [];
    }
    const items = [];
    raw.forEach((entry, i) => {
        const prefix = `${context}[${i}]`;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            errors.push(`${prefix}: not an object, dropped`);
            return;
        }
        const o = entry;
        const before = errors.length;
        const title = requiredText(o.title, errors, `${prefix}.title`);
        const detail = requiredText(o.detail, errors, `${prefix}.detail`);
        const verification = requiredText(o.verification, errors, `${prefix}.verification`);
        const owner = typeof o.owner === 'string' ? o.owner.trim() : '';
        if (!VALID_OWNERS.has(owner)) {
            errors.push(`${prefix}.owner: invalid owner "${owner}" (must be executor|user), dropped`);
        }
        if (errors.length !== before)
            return;
        items.push({
            id: `action-${i + 1}`,
            title,
            detail,
            owner: owner,
            verification,
        });
    });
    return items;
}
function requiredText(raw, errors, field) {
    if (typeof raw !== 'string' || !raw.trim()) {
        errors.push(`${field}: expected a non-empty string`);
        return '';
    }
    return raw;
}
function stringList(raw, errors, field) {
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
export function parseSummary(raw, errors) {
    const before = errors.length;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push('summarizer: missing or invalid JSON object');
        return { valid: false, conclusion: '', candidates: [] };
    }
    const o = raw;
    const conclusion = requiredText(o.conclusion, errors, 'summarizer.conclusion');
    const candidates = parseActionItems(o.candidates, errors, 'summarizer.candidates');
    return { valid: errors.length === before, conclusion, candidates };
}
/** Strict verification parse. No substring guessing (R08). */
export function parseVerification(raw, errors) {
    const before = errors.length;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push('verification: missing or invalid JSON object');
        return { valid: false, status: 'unknown', issues: ['Verification could not be parsed; see rawText'], correctedSummary: '' };
    }
    const o = raw;
    const passed = o.passed;
    if (typeof passed !== 'boolean') {
        errors.push('verification.passed: expected boolean');
    }
    const issues = stringList(o.issues, errors, 'verification.issues');
    if (typeof o.corrected_summary !== 'string')
        errors.push('verification.corrected_summary: expected string');
    if (passed === true && issues.length > 0)
        errors.push('verification: passed=true contradicts non-empty issues');
    const valid = errors.length === before;
    return {
        valid,
        status: valid ? (passed ? 'passed' : 'failed') : 'unknown',
        issues,
        correctedSummary: typeof o.corrected_summary === 'string' ? o.corrected_summary : '',
    };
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
export function parseInformationGaps(rawGaps, rawFlag, pushError) {
    const gaps = [];
    let block = false;
    if (rawGaps !== undefined) {
        if (!Array.isArray(rawGaps)) {
            pushError('information_gaps: expected array');
        }
        else {
            for (let i = 0; i < rawGaps.length; i++) {
                if (gaps.length >= 10) {
                    pushError('information_gaps: capped at 10, extras dropped');
                    break;
                }
                const g = rawGaps[i];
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
                    question: g.question.trim(),
                    why_needed: g.why_needed.trim(),
                    ...(typeof g.suggested_source === 'string' ? { suggested_source: g.suggested_source } : {}),
                });
            }
        }
    }
    if (rawFlag !== undefined) {
        if (typeof rawFlag !== 'boolean') {
            pushError('gaps_block_conclusion: expected boolean');
        }
        else {
            block = rawFlag;
        }
    }
    return { gaps, block };
}
export function parseDecision(raw, errors) {
    const before = errors.length;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push('decision: missing or invalid JSON object');
        return { valid: false, conclusion: '', confidence: 'unknown', dissent: ['Decision could not be parsed; see rawText'], approvedActions: [], informationGaps: [], gapsBlockConclusion: false, gapErrors: [] };
    }
    const o = raw;
    const confidence = o.confidence;
    const validConfidence = ['high', 'medium', 'low'].includes(confidence)
        ? confidence
        : 'unknown';
    if (validConfidence === 'unknown')
        errors.push('decision.confidence: expected high|medium|low');
    const conclusion = requiredText(o.conclusion, errors, 'decision.conclusion');
    const dissent = stringList(o.dissent, errors, 'decision.dissent');
    const approvedActions = parseActionItems(o.approved_actions, errors, 'decision.approved_actions');
    const valid = errors.length === before;
    // Gaps are parsed AFTER validity is fixed: gap-format problems are
    // audited via gapErrors but never flip the decision's validity.
    const gapErrors = [];
    const { gaps: informationGaps, block: gapsBlockConclusion } = parseInformationGaps(o.information_gaps, o.gaps_block_conclusion, (m) => gapErrors.push(`decision.${m}`));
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
