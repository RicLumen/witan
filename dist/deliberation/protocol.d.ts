/**
 * The deliberation protocol:
 *
 *   Round 1 (blind) → Rounds 2..N (cross-examination) → summarize → verify → decide
 *
 * Roles come from config — any participant can fill any role.
 * Unavailable participants are excluded with a record (graceful degradation),
 * never silently, never fatal unless nobody remains.
 */
import type { WitanConfig } from '../config/types.js';
import type { AIProvider } from '../providers/types.js';
import { type DeliberationResult } from './output.js';
export interface DeliberationEvents {
    onEvent?: (event: string) => void;
}
export interface DeliberationOptions extends DeliberationEvents {
    /** Override provider creation (testing, custom transports). */
    createProvider?: (id: string, cfg: import('../config/types.js').ParticipantConfig) => AIProvider;
}
export declare function deliberate(topic: string, config: WitanConfig, opts?: DeliberationOptions): Promise<DeliberationResult>;
