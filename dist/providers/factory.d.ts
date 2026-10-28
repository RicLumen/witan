/**
 * Provider factory + availability resolution.
 *
 * Graceful degradation: unavailable participants are reported, not fatal —
 * the deliberation core decides whether it can proceed with the remainder.
 */
import type { ParticipantConfig } from '../config/types.js';
import { type EffortDiagnostic } from '../models/catalog.js';
import type { AIProvider, ProviderStatus } from './types.js';
import { type EvidenceCapability } from '../admission/evidence.js';
import type { GatewayContext } from '../gateway/context.js';
/** Own resources across every exit. A nonthrowing cleanup reporter preserves the run's outcome. */
export declare function withProviderScope<T>(fn: () => Promise<T>, onDisposeError?: (error: AggregateError) => void): Promise<T>;
export declare function getEffortDiagnostic(provider: AIProvider): EffortDiagnostic | undefined;
/**
 * Runtime resolution boundary (spec §2): EVERY provider construction
 * resolves the participant's reasoning_effort here — against the FINAL
 * model the transport will actually use (factory defaults applied
 * first) and the ORIGINAL configured value (`requestedEffort`, which
 * the loader sidecar preserves past load-time stripping). The resolved
 * effective value is bound immutably at construction; transports
 * without an encoding channel yet simply carry the diagnostic.
 */
export declare function createProvider(id: string, cfg: ParticipantConfig, requestedEffort?: string, gatewayCtx?: GatewayContext): AIProvider;
export interface ResolvedParticipant {
    id: string;
    provider: AIProvider;
    status: ProviderStatus;
}
/**
 * Transports with a reasoning_effort encoding channel (spec §3).
 * A participant on any OTHER transport whose configured value survives
 * resolution (unverified: catalog-external model) cannot be served:
 * witan has no way to send the value, and silently dropping it while
 * reporting it as effective is forbidden (spec §4). Such participants
 * fail explicitly at run preparation, before any generation.
 */
export declare const EFFORT_ENCODING_CHANNELS: Set<string>;
/** Build providers for the given ids and check each one's availability. */
export declare function resolveParticipants(ids: string[], participants: Record<string, ParticipantConfig>, create?: (id: string, cfg: ParticipantConfig, requestedEffort?: string) => AIProvider, options?: {
    signal?: AbortSignal;
    /**
     * Restricted-read evidence admission (spec §8): when set, CLI transports
     * pass only with verified evidence for this implementation + config
     * (evidenceByParticipant); tool-free transports pass by construction.
     * v1 maps failures to degraded-excluded; v2 checks separately and blocks
     * the whole session, so it must NOT pass this flag (failures would be
     * swallowed as degraded instead of blocking).
     */
    requireRestrictedRead?: boolean;
    evidenceByParticipant?: Record<string, EvidenceCapability>;
    onProvider?: (provider: AIProvider) => void;
}): Promise<ResolvedParticipant[]>;
