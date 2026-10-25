import { describe, expect, it } from 'vitest';
import {
  createManifest,
  issueCallSnapshot,
  rebuildCallInputs,
  verifyCallDocs,
} from './manifest.js';

const files = [
  { name: 'brief.md', content: '# Topic\n' },
  { name: 'notes/summary.md', content: 'summary' },
];

describe('createManifest', () => {
  it('derives a stable identity independent of input order', () => {
    const a = createManifest(files);
    const b = createManifest([...files].reverse());
    expect(a.id).toBe(b.id);
    expect(a.entries.map((e) => e.name)).toEqual(['brief.md', 'notes/summary.md']);
    expect(a.entries[0].bytes).toBe(Buffer.byteLength('# Topic\n', 'utf8'));
  });

  it('rejects absolute, escaping, empty, and duplicate names', () => {
    expect(() => createManifest([{ name: '/etc/passwd', content: 'x' }])).toThrow(/invalid document name/);
    expect(() => createManifest([{ name: '../escape.md', content: 'x' }])).toThrow(/invalid document name/);
    expect(() => createManifest([{ name: 'a//b.md', content: 'x' }])).toThrow(/invalid document name/);
    expect(() => createManifest([{ name: 'a.md', content: 'x' }, { name: 'a.md', content: 'y' }])).toThrow(/duplicate/);
  });

  it('changes identity when any content changes', () => {
    const a = createManifest(files);
    const b = createManifest([{ name: 'brief.md', content: '# Topic!\n' }, files[1]]);
    expect(a.id).not.toBe(b.id);
  });
});

describe('call snapshot lifecycle', () => {
  it('verifies a call against its own snapshot', () => {
    const manifest = createManifest(files);
    const snapshot = issueCallSnapshot(manifest, 'alice', 'phase-1');
    expect(verifyCallDocs(snapshot, manifest, files).ok).toBe(true);
    expect(snapshot.manifestId).toBe(manifest.id);
    expect(snapshot.participantId).toBe('alice');
  });

  it('treats same-call mutation as tampering, and a new call snapshot as legitimate', () => {
    const manifest = createManifest(files);
    const snapshot = issueCallSnapshot(manifest, 'alice', 'phase-1');
    const mutated = [{ name: 'brief.md', content: '# Topic (edited)\n' }, files[1]];
    expect(verifyCallDocs(snapshot, manifest, mutated).ok).toBe(false);
    // New call, new manifest, new snapshot: legitimate publication, not tampering.
    const manifest2 = createManifest(mutated);
    const snapshot2 = issueCallSnapshot(manifest2, 'alice', 'phase-2');
    expect(verifyCallDocs(snapshot2, manifest2, mutated).ok).toBe(true);
  });

  it('refuses resume rebuild on any mismatch, without consuming the checkpoint', () => {
    const persisted = createManifest(files);
    expect(rebuildCallInputs(persisted, files).ok).toBe(true);
    expect(rebuildCallInputs(persisted, [{ name: 'brief.md', content: 'other' }, files[1]]).ok).toBe(false);
    expect(rebuildCallInputs(persisted, [files[0]]).ok).toBe(false);
  });

  it('rejects a persisted manifest whose entries are inconsistent with its id (round-2 item 7)', () => {
    const persisted = createManifest(files);
    // The reviewer's round-2 repro, verbatim in effect: only the
    // persisted entry's sha256 is tampered, id and files unchanged.
    // Previously this returned ok:true (the tampered entry was never
    // used, but the corruption itself was not rejected).
    const tampered = {
      ...persisted,
      entries: [{ ...persisted.entries[0], sha256: 'deadbeef' }, persisted.entries[1]],
    };
    const result = rebuildCallInputs(tampered, files);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/inconsistent with manifest id/);
  });
});
