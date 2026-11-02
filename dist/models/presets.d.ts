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
import type { AuthDeclaration, ConnectionConfig, ParticipantConfig } from '../config/types.js';
import type { RawConfigFile } from '../config/edit.js';
/**
 * Gateway preset connection. The endpoint is an origin. Auth is one of
 * the four states: loopback writes explicit `none`; anything else writes
 * `unknown` until the user points it at a bearer credential from
 * `witan auth add-api-key`. No placeholder key is written.
 */
export interface PresetConnection {
    endpoint: string;
    wire_protocol: 'chat' | 'responses' | 'gemini';
    route_profile: string;
}
export interface ProviderPreset {
    id: string;
    name: string;
    transport: string;
    base_url?: string;
    /** Environment variable name; written to config as an unexpanded ${NAME} reference. */
    api_key_env?: string;
    /** Local endpoint whose default server ignores credentials; a placeholder literal is written. */
    local?: boolean;
    /** When set, instantiation writes connections + auth and a gateway participant. */
    connection?: PresetConnection;
    note?: string;
}
/** Placeholder written for local presets: the current provider requires a non-empty key. Not a secret. */
export declare const LOCAL_PLACEHOLDER_KEY = "local";
/** Participant-id grammar for preset ids and --as names (selection syntax reserves / , @). */
export declare const PARTICIPANT_ID_RE: RegExp;
export declare const PRESETS: ProviderPreset[];
/** 127.0.0.0/8, localhost, and ::1. Magpie's default listener is 127.0.0.1. */
export declare function isLoopbackEndpoint(endpoint: string): boolean;
/**
 * Four-state auth for a gateway preset endpoint. Loopback is explicit
 * no-auth. Any other host is `unknown` (not admissible) until the user
 * replaces it with a bearer credential ref. Never a placeholder key.
 */
export declare function authDeclarationForEndpoint(endpoint: string): AuthDeclaration;
/** Integrity rules for the built-in catalog (spec acceptance 5). Throws on the first violation. */
export declare function validatePresets(presets?: ProviderPreset[]): void;
export declare function findPreset(id: string): ProviderPreset | undefined;
/** The participant entry a preset instantiates to. `id` is the written participant name. */
export declare function presetEntry(preset: ProviderPreset, id?: string): ParticipantConfig;
export interface Instantiation {
    id: string;
    preset: ProviderPreset;
    entry: ParticipantConfig;
    /** Present when the preset writes a connection. Keyed by the participant id. */
    connections?: Record<string, ConnectionConfig>;
    /** Present with `connections`. Loopback is `none`; other hosts are `unknown`. */
    auth?: Record<string, AuthDeclaration>;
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
