import { type DocumentManifest } from './manifest.js';
export interface ViewSection {
    /** Role prefix: 'own' | 'public' | 'feedback' (any non-empty segment works). */
    prefix: string;
    files: {
        name: string;
        content: string;
    }[];
}
/** Assemble a view's file list with role prefixes; rejects prefix/name collisions. */
export declare function buildViewFiles(sections: ViewSection[]): {
    name: string;
    content: string;
}[];
export interface PublishedDocs {
    dir: string;
    manifest: DocumentManifest;
}
/** Publisher budgets (P2): a hostile or buggy supplier must not be able to make the host stage unbounded files. */
export declare const MAX_PUBLISHED_FILES = 100;
export declare const MAX_PUBLISHED_TOTAL_BYTES: number;
/**
 * Write files to dir (creating parents), then read back and verify every
 * entry against the manifest. Throws on any mismatch; the caller must not
 * spawn a CLI for an unverified directory.
 */
export declare function publishCallDocs(dir: string, files: {
    name: string;
    content: string;
}[]): PublishedDocs;
