/**
 * Provider factory + availability resolution.
 *
 * Graceful degradation: unavailable participants are reported, not fatal —
 * the deliberation core decides whether it can proceed with the remainder.
 */
import type { ParticipantConfig } from '../config/types.js';
import type { AIProvider, ProviderStatus } from './types.js';
export declare function createProvider(id: string, cfg: ParticipantConfig): AIProvider;
export interface ResolvedParticipant {
    id: string;
    provider: AIProvider;
    status: ProviderStatus;
}
/** Build providers for the given ids and check each one's availability. */
export declare function resolveParticipants(ids: string[], participants: Record<string, ParticipantConfig>, create?: (id: string, cfg: ParticipantConfig) => AIProvider): Promise<ResolvedParticipant[]>;
