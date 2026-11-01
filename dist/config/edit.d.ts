import { type AuthDeclaration, type ConnectionConfig, type ParticipantConfig, type RolesConfig } from './types.js';
export interface RawConfigFile {
    path: string;
    text: string;
    /** Raw parsed YAML (env references NOT expanded). */
    raw: Record<string, unknown>;
}
export declare function readRawConfig(explicitPath?: string): RawConfigFile;
/** Raw (unexpanded) participant entry of a source, for connection inheritance. */
export declare function rawParticipant(raw: Record<string, unknown>, id: string): ParticipantConfig | undefined;
/**
 * Connection fields a new participant inherits from its source.
 * Credentials are copied as the raw reference (e.g. "${GOOGLE_API_KEY}"),
 * never the expanded value. system_prompt is participant-specific and is
 * deliberately NOT inherited.
 */
export declare function inheritConnection(source: ParticipantConfig): ParticipantConfig;
/** Field-level patch for an existing participant (null removes the field). */
export interface ParticipantPatch {
    model?: string;
    reasoning_effort?: string | null;
}
export interface ConfigEdits {
    /** Participants that do not exist yet; written as full entries. */
    newParticipants?: Record<string, ParticipantConfig>;
    /** Existing participants; only the named fields are touched. */
    patchParticipants?: Record<string, ParticipantPatch>;
    /** Connection entries that do not exist yet. Existing keys are refused. */
    newConnections?: Record<string, ConnectionConfig>;
    /** Auth declarations that do not exist yet. Existing keys are refused. */
    newAuth?: Record<string, AuthDeclaration>;
    roles?: RolesConfig;
}
/** Apply edits as source splices; untouched bytes are preserved exactly. */
export declare function editConfigText(text: string, edits: ConfigEdits): string;
/** Parse edited text the way loadConfig would and run full validation. */
export declare function validateEditedText(text: string): void;
/**
 * Validate and check the base text before atomic replacement.
 * baseText is null only when the file did not exist at the base read.
 * On any failure the destination is untouched.
 */
export declare function writeConfigAtomic(path: string, newText: string, baseText: string | null): void;
