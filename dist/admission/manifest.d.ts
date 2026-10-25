export interface ManifestEntry {
    name: string;
    bytes: number;
    sha256: string;
}
export interface DocumentManifest {
    id: string;
    entries: ManifestEntry[];
    createdAt: number;
}
export interface CallSnapshot {
    snapshotId: string;
    manifestId: string;
    participantId: string;
    phase: string;
    issuedAt: number;
}
export declare function sha256Hex(content: string | Buffer): string;
/** Publish a manifest: validates names, hashes contents, sorts entries, derives the snapshot identity. */
export declare function createManifest(files: {
    name: string;
    content: string;
}[], now?: number): DocumentManifest;
/**
 * The manifest id formula, factored out so checkpoint validation and
 * rebuild checks can verify a persisted manifest's self-consistency
 * (entries ⟹ id) without re-hashing file contents. Entries are sorted
 * before hashing, exactly as createManifest does.
 */
export declare function manifestIdForEntries(entries: {
    name: string;
    bytes: number;
    sha256: string;
}[]): string;
/** Issue one call's snapshot, bound to manifest + participant + phase. The optional nonce disambiguates same-millisecond calls with identical inputs (the provider's per-call counter). */
export declare function issueCallSnapshot(manifest: DocumentManifest, participantId: string, phase: string, now?: number, nonce?: string | number): CallSnapshot;
/** Same-call tamper check: the call's actual docs must re-hash to its snapshot manifest. */
export declare function verifyCallDocs(snapshot: CallSnapshot, manifest: DocumentManifest, files: {
    name: string;
    content: string;
}[]): {
    ok: boolean;
    reason?: string;
};
/** Resume rebuild (spec §6): persisted manifest + contents must re-hash identically, else refuse. */
export declare function rebuildCallInputs(persisted: DocumentManifest, files: {
    name: string;
    content: string;
}[]): {
    ok: boolean;
    reason?: string;
};
