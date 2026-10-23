import { type ParticipantConfig, type WitanConfig } from './types.js';
export declare function defaultConfigPath(): string;
/** Expand ${VAR} from environment. Empty string when unset. Exported for testing. */
export declare function expandEnv(value: unknown): unknown;
export declare function loadConfig(explicitPath?: string): WitanConfig;
/** The participant's reasoning_effort as originally configured, if any. */
export declare function originalReasoningEffort(participants: Record<string, ParticipantConfig>, id: string): string | undefined;
/**
 * Validate role assignments and protocol preconditions BEFORE any model
 * call (R15). Throws on error.
 */
export declare function validateConfig(config: WitanConfig): void;
