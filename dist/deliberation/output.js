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
/** Extract the first ```json fenced block; null when absent. */
export function extractJsonBlock(text) {
    const match = text.match(/```json\s*([\s\S]*?)```/);
    if (!match)
        return null;
    try {
        return JSON.parse(match[1]);
    }
    catch {
        return null;
    }
}
const VALID_OWNERS = new Set(['executor', 'user']);
/**
 * Strict action-item validation. Invalid items are dropped and reported —
 * never auto-promoted to executable placeholders (R20).
 */
export function parseActionItems(raw, errors, context) {
    if (raw == null)
        return [];
    if (!Array.isArray(raw)) {
        errors.push(`${context}: expected an array of action items, got ${typeof raw}`);
        return [];
    }
    const items = [];
    raw.slice(0, 50).forEach((entry, i) => {
        const prefix = `${context}[${i}]`;
        if (!entry || typeof entry !== 'object') {
            errors.push(`${prefix}: not an object, dropped`);
            return;
        }
        const o = entry;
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
            owner: owner,
            verification: typeof o.verification === 'string' ? o.verification : '',
        });
    });
    return items;
}
/** Strict verification parse. No substring guessing (R08). */
export function parseVerification(raw, errors) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push('verification: missing or invalid JSON object');
        return { status: 'unknown', issues: [], correctedSummary: '' };
    }
    const o = raw;
    const passed = o.passed;
    if (typeof passed !== 'boolean') {
        errors.push('verification.passed: expected boolean');
        return { status: 'unknown', issues: [], correctedSummary: '' };
    }
    const issues = Array.isArray(o.issues)
        ? o.issues.filter((x) => typeof x === 'string')
        : [];
    return {
        status: passed ? 'passed' : 'failed',
        issues,
        correctedSummary: typeof o.corrected_summary === 'string' ? o.corrected_summary : '',
    };
}
/** Strict decision parse. No substring guessing (R08). */
export function parseDecision(raw, errors) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push('decision: missing or invalid JSON object');
        return { conclusion: '', confidence: 'unknown', dissent: [], approvedActions: [] };
    }
    const o = raw;
    const confidence = o.confidence;
    const validConfidence = ['high', 'medium', 'low'].includes(confidence)
        ? confidence
        : 'unknown';
    if (validConfidence === 'unknown')
        errors.push('decision.confidence: expected high|medium|low');
    const dissent = Array.isArray(o.dissent)
        ? o.dissent.filter((x) => typeof x === 'string')
        : [];
    const approvedActions = parseActionItems(o.approved_actions, errors, 'decision.approved_actions');
    return {
        conclusion: typeof o.conclusion === 'string' ? o.conclusion : '',
        confidence: validConfidence,
        dissent,
        approvedActions,
    };
}
