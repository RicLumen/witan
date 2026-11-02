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
    /** Gateway connection origin. Discovery GETs this origin; it is not a base path. */
    endpoint?: string;
    /** Official Gemini credential shape. API keys use the key query; oauth uses Bearer. */
    credentialKind?: 'api-key' | 'oauth';
    /** Cloud project id for x-goog-user-project. Absent on API keys. */
    userProject?: string;
    /** Four-state auth for a gateway source. Absent on other transports. */
    authState?: 'no-auth' | 'configured' | 'unknown' | 'invalid';
    quotaGroup?: string;
    freeTier: FreeTier;
}
/** Existence and bearer secret for a witan credential. Must not log the secret. */
export interface GatewayCredentialReader {
    exists(id: string): boolean;
    bearer(id: string): string | undefined;
    kind?(id: string): 'api-key' | 'oauth' | undefined;
    accountId?(id: string): string | undefined;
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
    /** GET {origin}/v1/models. Not the host forwarder. */
    gateway(profile: SourceProfile): Promise<ListerResult>;
    /** GET https://api.openai.com/v1/models. Not a generation call. */
    openaiResponses(profile: SourceProfile): Promise<ListerResult>;
    /** GET the official Gemini models list. Not a generation call. */
    geminiGenerate(profile: SourceProfile): Promise<ListerResult>;
}
export declare const defaultListers: TransportListers;
/** Opens the auth dir only when a credential is actually looked up. */
export declare function defaultGatewayCredentials(): GatewayCredentialReader;
/** Derive one source profile per configured participant. */
export declare function deriveSources(config: WitanConfig, creds?: GatewayCredentialReader): SourceProfile[];
/** Zero-tool admission for a transport, via its provider's declared toolPolicy. */
export declare function transportAdmitted(profile: SourceProfile): boolean;
export declare function discoverSource(profile: SourceProfile, listers?: TransportListers): Promise<SourceDiscovery>;
/** Discover all sources; per-source failures never abort the whole run. */
export declare function discoverAll(config: WitanConfig, listers?: TransportListers, creds?: GatewayCredentialReader): Promise<SourceDiscovery[]>;
export {};
