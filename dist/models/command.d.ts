import type { WitanConfig, ParticipantConfig, RolesConfig } from '../config/types.js';
import { type RawConfigFile, type ParticipantPatch } from '../config/edit.js';
import { type SourceDiscovery, type TransportListers } from './discovery.js';
export interface ModelsCommandOptions {
    config?: string;
    json?: boolean;
    interactive?: boolean;
    models?: string;
    activate?: boolean;
    preset?: string;
    as?: string;
}
export interface Selection {
    source: string;
    model: string;
    effort?: string;
}
/**
 * Participant id for a selection. The source id is reused ONLY for the
 * source's own configured model; every other model gets a suffixed id, so
 * distinct selections can never silently collapse into one participant.
 */
export declare function participantIdFor(raw: Record<string, unknown>, sel: Selection): string;
export declare function parseSelections(spec: string): Selection[];
export interface SavePlan {
    newParticipants: Record<string, ParticipantConfig>;
    patchParticipants: Record<string, ParticipantPatch>;
    roles?: RolesConfig;
    savedIds: string[];
    warnings: string[];
}
export declare function buildSave(rawFile: RawConfigFile, discoveries: SourceDiscovery[], selections: Selection[], activate: boolean, config: WitanConfig): SavePlan;
export declare function runModelsCommand(opts: ModelsCommandOptions, deps?: {
    listers?: TransportListers;
}): Promise<void>;
