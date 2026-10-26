/**
 * Document publisher (spec §3/§5 docs zone + §6 verification).
 *
 * The host publishes, per call, exactly the documents a participant may
 * read. Publishing is fail-closed: names are validated (relative, no
 * escapes, no duplicates), files are written, then read back and re-hashed
 * against the manifest — any mismatch aborts before any CLI spawns, so the
 * sandbox can never see content other than the manifest it was issued
 * against. A same-call swap (content or symlink) fails the read-back hash
 * unless the swapped content is byte-identical, which is harmless.
 *
 * Anonymous views (spec §5): the caller assembles the file list — own
 * materials, approved-public anonymized materials, phase-allowed feedback —
 * under role prefixes (own/, public/, feedback/). Content anonymity (no
 * identity-bearing names or text) is the CALLER's responsibility: this
 * module enforces structure, never content. Real identity mappings,
 * undisclosed votes, other members' private analysis, and future-phase
 * materials must never be passed in.
 */
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createManifest, sha256Hex, type DocumentManifest } from './manifest.js';

export interface ViewSection {
  /** Role prefix: 'own' | 'public' | 'feedback' (any non-empty segment works). */
  prefix: string;
  files: { name: string; content: string }[];
}

/** Assemble a view's file list with role prefixes; rejects prefix/name collisions. */
export function buildViewFiles(sections: ViewSection[]): { name: string; content: string }[] {
  const seen = new Set<string>();
  const out: { name: string; content: string }[] = [];
  for (const section of sections) {
    if (!section.prefix || section.prefix.includes('/') || section.prefix === '.' || section.prefix === '..') {
      throw new Error(`invalid view prefix: ${JSON.stringify(section.prefix)}`);
    }
    for (const file of section.files) {
      const name = `${section.prefix}/${file.name}`;
      if (seen.has(name)) throw new Error(`duplicate view file: ${JSON.stringify(name)}`);
      seen.add(name);
      out.push({ name, content: file.content });
    }
  }
  return out;
}

export interface PublishedDocs {
  dir: string;
  manifest: DocumentManifest;
}

/** Publisher budgets (P2): a hostile or buggy supplier must not be able to make the host stage unbounded files. */
export const MAX_PUBLISHED_FILES = 100;
export const MAX_PUBLISHED_TOTAL_BYTES = 1024 * 1024;

/**
 * Write files to dir (creating parents), then read back and verify every
 * entry against the manifest. Throws on any mismatch; the caller must not
 * spawn a CLI for an unverified directory.
 */
export function publishCallDocs(dir: string, files: { name: string; content: string }[]): PublishedDocs {
  if (files.length > MAX_PUBLISHED_FILES) {
    throw new Error(`published doc count ${files.length} exceeds cap ${MAX_PUBLISHED_FILES}`);
  }
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += Buffer.byteLength(file.content, 'utf8');
    if (totalBytes > MAX_PUBLISHED_TOTAL_BYTES) {
      throw new Error(`published doc total size exceeds cap ${MAX_PUBLISHED_TOTAL_BYTES} bytes`);
    }
  }
  const manifest = createManifest(files);
  for (const file of files) {
    const target = join(dir, file.name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content, 'utf8');
  }
  for (const entry of manifest.entries) {
    const target = join(dir, entry.name);
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`published doc is not a regular file: ${entry.name}`);
    const actual = readFileSync(target, 'utf8');
    if (sha256Hex(actual) !== entry.sha256) throw new Error(`published doc hash mismatch: ${entry.name}`);
  }
  return { dir, manifest };
}
