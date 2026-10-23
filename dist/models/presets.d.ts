/**
 * Provider presets: built-in connection templates.
 *
 * A preset is a one-time copy template — instantiating it writes a plain
 * participant entry (transport + endpoint + credential reference) into
 * the config. Nothing about the preset is persisted; the resulting
 * source is indistinguishable from a hand-written one in every later
 * flow (discovery, candidate save, activation, admission).
 *
 * Credentials are written ONLY as unexpanded ${ENV_VAR} references.
 * Local no-auth presets write a placeholder literal (not a secret);
 * subscription CLI presets write no api_key at all.
 */
import type { ParticipantConfig } from '../config/types.js';
import type { RawConfigFile } from '../config/edit.js';
export interface ProviderPreset {
    id: string;
    name: string;
    transport: string;
    base_url?: string;
    /** Environment variable name; written to config as an unexpanded ${NAME} reference. */
    api_key_env?: string;
    /** Local endpoint whose default server ignores credentials; a placeholder literal is written. */
    local?: boolean;
    note?: string;
}
/** Placeholder written for local presets: the current provider requires a non-empty key. Not a secret. */
export declare const LOCAL_PLACEHOLDER_KEY = "local";
/** Participant-id grammar for preset ids and --as names (selection syntax reserves / , @). */
export declare const PARTICIPANT_ID_RE: RegExp;
export declare const PRESETS: ProviderPreset[];
/** Integrity rules for the built-in catalog (spec acceptance 5). Throws on the first violation. */
export declare function validatePresets(presets?: ProviderPreset[]): void;
export declare function findPreset(id: string): ProviderPreset | undefined;
/** The participant entry a preset instantiates to. Connection fields only. */
export declare function presetEntry(preset: ProviderPreset): ParticipantConfig;
export interface Instantiation {
    id: string;
    preset: ProviderPreset;
    entry: ParticipantConfig;
}
/**
 * Resolve an instantiation against the current raw config.
 * Intentionally stricter than the models save path: an occupied id is
 * always refused (instantiation only creates new sources).
 */
export declare function planInstantiation(rawFile: RawConfigFile, presetId: string, asName?: string): Instantiation;
export declare function presetAuthLabel(preset: ProviderPreset): string;
export declare function runPresetsCommand(opts: {
    json?: boolean;
}): Promise<void>;
