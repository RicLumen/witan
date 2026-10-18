/**
 * Structured deliberation output. Machines read the JSON; humans read the markdown.
 */
/** Extract the first ```json fenced block; null when absent/invalid. */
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
export function normalizeActionItems(raw) {
    if (!Array.isArray(raw))
        return [];
    return raw.slice(0, 50).map((item, i) => {
        const o = (item ?? {});
        return {
            id: `action-${i + 1}`,
            title: String(o.title ?? `行动项 ${i + 1}`),
            detail: String(o.detail ?? ''),
            owner: String(o.owner ?? 'executor'),
            verification: String(o.verification ?? ''),
        };
    });
}
