import type { WitanConfig } from '../config/types.js';
import type { ProviderStatus } from '../providers/types.js';
import { type CatalogEntry } from './catalog.js';
export type DiscoveryStatus = 'ok' | 'no_auth' | 'enumeration_unavailable' | 'error';
export type FreeTier = 'yes' | 'no' | 'unknown';
export interface SourceProfile {
    id: string;
    transport: string;
    baseUrl?: string;
    /** Expanded key, used for network calls only. Never written back to disk. */
    apiKey?: string;
    quotaGroup?: string;
    freeTier: FreeTier;
}
export interface DiscoveredModel {
    source: string;
    model: string;
    /** True when the model came from a live enumeration; false for catalog fallback. */
    verified: boolean;
    catalog?: CatalogEntry;
}
export interface SourceDiscovery {
    source: string;
    transport: string;
    status: DiscoveryStatus;
    detail?: string;
    /** Zero-tool deliberation admission for this source's transport. */
    admitted: boolean;
    freeTier: FreeTier;
    models: DiscoveredModel[];
}
interface ListerResult {
    status: DiscoveryStatus;
    detail?: string;
    models?: string[];
}
/** Transport listers, injectable for tests. */
export interface TransportListers {
    openaiCompatible(profile: SourceProfile): Promise<ListerResult>;
    gemini(profile: SourceProfile): Promise<ListerResult>;
    cliStatus(profile: SourceProfile): Promise<ProviderStatus>;
}
export declare const defaultListers: TransportListers;
/** Derive one source profile per configured participant. */
export declare function deriveSources(config: WitanConfig): SourceProfile[];
/** Zero-tool admission for a transport, via its provider's declared toolPolicy. */
export declare function transportAdmitted(profile: SourceProfile): boolean;
export declare function discoverSource(profile: SourceProfile, listers?: TransportListers): Promise<SourceDiscovery>;
/** Discover all sources; per-source failures never abort the whole run. */
export declare function discoverAll(config: WitanConfig, listers?: TransportListers): Promise<SourceDiscovery[]>;
export {};
