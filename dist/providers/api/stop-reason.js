const TOKEN_LIMIT = new Set(['length', 'max_tokens']);
/** Upstream names for "the filter stopped or withheld the answer". */
const CONTENT_FILTER = new Set([
    'content_filter',
    'safety',
    'recitation',
    'language',
    'blocklist',
    'prohibited_content',
    'spii',
    'image_safety',
]);
export class IncompleteGenerationError extends Error {
    kind;
    /** Upstream value, unchanged apart from being the string that was reported. */
    stopReason;
    /**
     * Receipt for the attempt that stopped early. Carries reported usage
     * when the endpoint sent it. Never includes the partial text.
     */
    receipt;
    constructor(transport, kind, stopReason, receipt) {
        super(`${transport} response incomplete: ${kind} (${stopReason})`);
        this.name = 'IncompleteGenerationError';
        this.kind = kind;
        this.stopReason = stopReason;
        this.receipt = receipt;
    }
}
/** Throws when the reported stop means the answer is not complete. */
export function assertCompleteGeneration(transport, stopReason, receipt) {
    if (typeof stopReason !== 'string')
        return;
    const key = stopReason.trim().toLowerCase();
    if (!key)
        return;
    if (TOKEN_LIMIT.has(key))
        throw new IncompleteGenerationError(transport, 'token_limit', stopReason, receipt);
    if (CONTENT_FILTER.has(key))
        throw new IncompleteGenerationError(transport, 'content_filter', stopReason, receipt);
}
