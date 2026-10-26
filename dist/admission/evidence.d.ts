import type { AIProvider } from '../providers/types.js';
export type EvidenceKind = 'tool-capability' | 'session-isolation' | 'runtime-isolation';
export declare const EVIDENCE_KINDS: readonly EvidenceKind[];
export interface EvidenceRecord {
    kind: EvidenceKind;
    /** Implementation identity: transport + binary identity + version. */
    implementation: string;
    /** sha256 of the canonical config JSON (tool args, settings, wrapper version). */
    configHash: string;
    /** Epoch ms. */
    issuedAt: number;
    /** Epoch ms; absent means no expiry (still subject to drift rules). */
    expiresAt?: number;
    /** Desensitized detail only. */
    detail?: string;
}
export interface EvidenceCapability {
    records: EvidenceRecord[];
}
export interface EvidenceVerdict {
    verified: boolean;
    reason?: string;
    detail?: string;
}
/** Stable sha256 over canonical JSON (sorted keys, recursive). */
export declare function hashCanonicalConfig(value: unknown): string;
/** All three kinds present, same implementation + config, unexpired. Fail-closed on any defect. */
export declare function verifyEvidenceCapability(capability: EvidenceCapability | undefined, now?: number): EvidenceVerdict;
/**
 * Admission criterion (spec §8). Tool-free transports (toolPolicy 'disabled',
 * e.g. pure chat APIs and mock) pass by construction. CLI transports pass
 * only with verified restricted-read evidence that matches EXACTLY the
 * implementation + config the provider instance will actually launch with
 * (its restrictedReadBinding). A provider without a binding — direct mode,
 * unresolvable binary, or a transport with no restricted-read mode such as
 * codex-cli — can never be admitted, no matter what evidence is presented:
 * presenting another implementation's evidence (e.g. codex-cli carrying
 * claude-code evidence) fails on the binding mismatch. The verdict binds
 * to the evidence + the actual launch configuration, never to the adapter.
 */
export declare function isAdmissibleProvider(provider: AIProvider, capability?: EvidenceCapability, now?: number): EvidenceVerdict;
