import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildViewFiles, publishCallDocs } from './publisher.js';

describe('buildViewFiles', () => {
  it('prefixes sections and rejects collisions and bad prefixes', () => {
    const files = buildViewFiles([
      { prefix: 'own', files: [{ name: 'brief.md', content: 'a' }] },
      { prefix: 'public', files: [{ name: 'summary.md', content: 'b' }] },
    ]);
    expect(files.map((f) => f.name)).toEqual(['own/brief.md', 'public/summary.md']);
    expect(() => buildViewFiles([
      { prefix: 'own', files: [{ name: 'x.md', content: 'a' }] },
      { prefix: 'own', files: [{ name: 'x.md', content: 'b' }] },
    ])).toThrow(/duplicate/);
    expect(() => buildViewFiles([{ prefix: '../escape', files: [] }])).toThrow(/invalid view prefix/);
  });
});

describe('publishCallDocs', () => {
  it('writes files and verifies them against the manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-publish-test-'));
    try {
      const files = [
        { name: 'own/brief.md', content: '# Brief\n' },
        { name: 'public/summary.md', content: 'summary' },
      ];
      const published = publishCallDocs(dir, files);
      expect(published.dir).toBe(dir);
      expect(published.manifest.entries.map((e) => e.name)).toEqual(['own/brief.md', 'public/summary.md']);
      expect(readFileSync(join(dir, 'own/brief.md'), 'utf8')).toBe('# Brief\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid names before spawning anything', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-publish-test-'));
    try {
      expect(() => publishCallDocs(dir, [{ name: '../escape.md', content: 'x' }])).toThrow(/invalid document name/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces file-count and total-size caps before writing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-publish-test-'));
    try {
      const many = Array.from({ length: 101 }, (_, i) => ({ name: `f${i}.md`, content: 'x' }));
      expect(() => publishCallDocs(dir, many)).toThrow(/exceeds cap/);
      const big = [{ name: 'big.md', content: 'x'.repeat(1024 * 1024 + 1) }];
      expect(() => publishCallDocs(dir, big)).toThrow(/exceeds cap/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
