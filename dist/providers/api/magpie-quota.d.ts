import type { WitanConfig } from '../../config/types.js';
export interface MagpieWindowView {
    name?: string;
    used?: number;
    resetsAt?: string;
    unit?: string;
    limit?: number;
    /** Magpie's `balance` (leftover the vendor stated). Not witan `remaining`. */
    balance?: number;
    unlimited?: boolean;
}
export interface MagpieAccountView {
    provider: string;
    name?: string;
    user?: string;
    windows: MagpieWindowView[];
}
export interface MagpieQuotaView {
    reported_by: 'magpie';
    /** Always unknown. A magpie report is not pool verification. */
    pool_state: 'unknown';
    accounts: MagpieAccountView[];
    /** The read produced no report. Not a zero balance. */
    unread?: string;
}
/** Copy the window fields magpie actually emits. Unknown keys are dropped. */
export declare function parseMagpieQuotas(body: unknown): MagpieQuotaView;
export declare function formatMagpieQuotaView(view: MagpieQuotaView): string[];
export declare function observeMagpieQuotas(endpoint: string, opts?: {
    bearer?: string;
    timeoutMs?: number;
}): Promise<MagpieQuotaView>;
/**
 * Lines for doctor and the post-run status print. Returns [] when the
 * config has no chat gateway connection, so non-magpie runs do no I/O.
 * Never throws. Not called from chat.
 */
export declare function magpieQuotaStatusLines(config: WitanConfig, opts?: {
    bearerFor?: (id: string) => string | undefined;
    timeoutMs?: number;
}): Promise<string[]>;
