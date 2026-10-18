import { type WitanConfig } from './types.js';
export declare function defaultConfigPath(): string;
export declare function loadConfig(path?: string): WitanConfig;
/** Validate role assignments reference real participants. Throws on error. */
export declare function validateConfig(config: WitanConfig): string[];
