/**
 * Provider factory + availability resolution.
 *
 * Graceful degradation: unavailable participants are reported, not fatal —
 * the deliberation core decides whether it can proceed with the remainder.
 */
import type { ParticipantConfig } from '../config/types.js';
import type { AIProvider, ProviderStatus } from './types.js';
/** Own resources even when a caller (including frozen v2) returns early. */
export declare function withProviderScope<T>(fn: () => Promise<T>): Promise<T>;
export declare function createProvider(id: string, cfg: ParticipantConfig): AIProvider;
export interface ResolvedParticipant {
    id: string;
    provider: AIProvider;
    status: ProviderStatus;
}
/** Build providers for the given ids and check each one's availability. */
export declare function resolveParticipants(ids: string[], participants: Record<string, ParticipantConfig>, create?: (id: string, cfg: ParticipantConfig) => AIProvider, options?: {
    signal?: AbortSignal;
    requireZeroTools?: boolean;
    onProvider?: (provider: AIProvider) => void;
}): Promise<ResolvedParticipant[]>;
