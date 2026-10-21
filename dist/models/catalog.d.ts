/**
 * Model capabilities catalog.
 *
 * Witan-maintained static metadata, shipped with the package. The catalog
 * ANNOTATES discovery results; it is not a whitelist — models discovered
 * live but absent here are listed normally, with capabilities "unknown".
 *
 * "Unknown" and "unsupported" are different states and must never be
 * conflated: unknown means we have no verified data for that
 * model/transport combination; unsupported means a verified empty option
 * list.
 *
 * reasoning_effort values are the model's NATIVE option values (e.g.
 * GPT's low/medium/high/xhigh/max/ultra). Witan stores and passes them
 * through unchanged — no normalized scale, no mapping table.
 */
export interface CatalogEntry {
    /** Native reasoning-effort option values. Empty array = verified unsupported. Undefined (no entry) = unknown. */
    reasoningEffortOptions: string[];
    /** The model's own default when the parameter is omitted, if verified. */
    defaultEffort?: string;
    note?: string;
}
/** Look up catalog metadata. Undefined = unknown (NOT unsupported). */
export declare function lookupCatalog(transport: string, model: string): CatalogEntry | undefined;
/** All model ids the catalog knows for a transport (catalog-only discovery). */
export declare function catalogModelsForTransport(transport: string): string[];
export type EffortResolution = {
    state: 'unset';
} | {
    state: 'ok';
    requested: string;
    effective: string;
} | {
    state: 'unverified';
    requested: string;
    effective: string;
    warning: string;
} | {
    state: 'invalid';
    requested: string;
    effective?: string;
    warning: string;
};
/**
 * Resolve a participant's configured reasoning_effort against the catalog.
 * Invalid values are never passed through silently: the effective setting
 * falls back to omitting the parameter (provider default).
 */
export declare function resolveReasoningEffort(transport: string, model: string | undefined, requested?: string): EffortResolution;
