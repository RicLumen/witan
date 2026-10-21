import { type ParticipantConfig, type RolesConfig } from './types.js';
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
/** Apply edits to a parsed document; returns the new document text. */
export declare function editConfigText(text: string, edits: {
    upsertParticipants?: Record<string, ParticipantConfig>;
    roles?: RolesConfig;
}): string;
/** Parse edited text the way loadConfig would and run full validation. */
export declare function validateEditedText(text: string): void;
/** Validate-then-atomically-write. On any failure the original is untouched. */
export declare function writeConfigAtomic(path: string, newText: string): void;
