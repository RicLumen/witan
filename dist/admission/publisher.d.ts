import { type DocumentManifest } from './manifest.js';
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
