/**
 * Document manifest + call snapshot (spec §3/§6).
 *
 * The host publishes, per call, exactly the documents a participant may
 * read: a manifest (sorted entries with per-file sha256) whose id is the
 * snapshot identity. Evidence binds to participant × phase × single call,
 * not to the whole run or sandbox.
 *
 * Lifecycle rule, encoded by the verify functions rather than by prose:
 * same-call mutation (the call's actual docs re-hash to something other
 * than its snapshot manifest) is tampering and fails; issuing a NEW
 * manifest + snapshot for a new call or new phase is legitimate publication
 * and never triggers the tamper path, because each call verifies against
 * its OWN snapshot. Resume rebuilds the pending call's frozen inputs from
 * the checkpoint-persisted manifest and refuses on any mismatch, without
 * consuming the checkpoint.
 */
import { createHash } from 'node:crypto';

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

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function validateName(name: string, seen: Set<string>): void {
  if (!name || name.startsWith('/') || name.includes('\0')) throw new Error(`invalid document name: ${JSON.stringify(name)}`);
  if (name.split('/').some((part) => part === '' || part === '..' || part === '.')) {
    throw new Error(`invalid document name: ${JSON.stringify(name)}`);
  }
  if (seen.has(name)) throw new Error(`duplicate document name: ${JSON.stringify(name)}`);
  seen.add(name);
}

/** Publish a manifest: validates names, hashes contents, sorts entries, derives the snapshot identity. */
export function createManifest(files: { name: string; content: string }[], now = Date.now()): DocumentManifest {
  const seen = new Set<string>();
  const entries = files
    .map(({ name, content }) => {
      validateName(name, seen);
      return { name, bytes: Buffer.byteLength(content, 'utf8'), sha256: sha256Hex(content) };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const id = manifestIdForEntries(entries);
  return { id, entries, createdAt: now };
}

/**
 * The manifest id formula, factored out so checkpoint validation and
 * rebuild checks can verify a persisted manifest's self-consistency
 * (entries ⟹ id) without re-hashing file contents. Entries are sorted
 * before hashing, exactly as createManifest does.
 */
export function manifestIdForEntries(entries: { name: string; bytes: number; sha256: string }[]): string {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return sha256Hex(sorted.map((e) => `${e.name}\n${e.bytes}\n${e.sha256}`).join('\n'));
}

/** Issue one call's snapshot, bound to manifest + participant + phase. The optional nonce disambiguates same-millisecond calls with identical inputs (the provider's per-call counter). */
export function issueCallSnapshot(manifest: DocumentManifest, participantId: string, phase: string, now = Date.now(), nonce?: string | number): CallSnapshot {
  if (!participantId || !phase) throw new Error('call snapshot requires participantId and phase');
  return {
    snapshotId: sha256Hex(`${manifest.id}\n${participantId}\n${phase}\n${now}\n${nonce ?? ''}`),
    manifestId: manifest.id,
    participantId,
    phase,
    issuedAt: now,
  };
}

/** Same-call tamper check: the call's actual docs must re-hash to its snapshot manifest. */
export function verifyCallDocs(snapshot: CallSnapshot, manifest: DocumentManifest, files: { name: string; content: string }[]): { ok: boolean; reason?: string } {
  if (snapshot.manifestId !== manifest.id) return { ok: false, reason: 'snapshot manifest mismatch' };
  let rebuilt: DocumentManifest;
  try {
    rebuilt = createManifest(files);
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  if (rebuilt.id !== manifest.id) return { ok: false, reason: 'call documents differ from snapshot manifest (same-call mutation)' };
  return { ok: true };
}

/** Resume rebuild (spec §6): persisted manifest + contents must re-hash identically, else refuse. */
export function rebuildCallInputs(persisted: DocumentManifest, files: { name: string; content: string }[]): { ok: boolean; reason?: string } {
  // Self-consistency first: a persisted entry tampered in place (id
  // unchanged) must be rejected even though the rebuilt-from-files
  // manifest would still match — the persisted list itself is corrupt.
  if (manifestIdForEntries(persisted.entries) !== persisted.id) {
    return { ok: false, reason: 'persisted manifest entries inconsistent with manifest id' };
  }
  let rebuilt: DocumentManifest;
  try {
    rebuilt = createManifest(files);
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  if (rebuilt.id !== persisted.id) return { ok: false, reason: 'rebuilt documents do not match persisted manifest' };
  if (rebuilt.entries.length !== persisted.entries.length) return { ok: false, reason: 'manifest entry count mismatch' };
  return { ok: true };
}
