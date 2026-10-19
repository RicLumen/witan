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
export function parseDecision(raw, errors) {
    const before = errors.length;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push('decision: missing or invalid JSON object');
        return { valid: false, conclusion: '', confidence: 'unknown', dissent: ['Decision could not be parsed; see rawText'], approvedActions: [] };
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
    return {
        valid,
        conclusion,
        confidence: valid ? validConfidence : 'unknown',
        dissent,
        approvedActions: valid ? approvedActions : [],
    };
}
