import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeProvider } from './claude-code.js';

function probeUnshare(): boolean {
  try {
    execFileSync('unshare', ['--user', '--map-root-user', '--mount', '--pid', '--fork', 'true'], { stdio: 'ignore', timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

// Fake CLI: ignores argv, echoes the stdin prompt, reports whether it runs
// sandboxed (the docs dir exists only inside the sandbox), then reads the
// published doc at the in-sandbox path. No credential needed; proves the
// provider integration path (publish -> wrapper -> run -> cleanup) end to end.
const fakeScript = `#!/bin/sh
echo "PROMPT-START"
cat
echo "PROMPT-END"
if ls /tmp/docs >/dev/null 2>&1; then echo "SANDBOXED"; else echo "DIRECT"; fi
echo "DOCS-START"
cat /tmp/docs/brief.md
echo "DOCS-END"
exit 0
`;

describe.skipIf(!probeUnshare())('ClaudeCodeProvider restricted-read mode', () => {
  it('runs sandboxed with exactly the passed docs readable', async () => {
    // Fake binary must live OUTSIDE /tmp: the sandbox binds tempDir over
    // /tmp, hiding any binary stored there. /var/tmp survives the bind.
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const homeDir = join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    const script = join(root, 'fake-claude');
    writeFileSync(script, fakeScript, 'utf8');
    chmodSync(script, 0o755);
    const provider = new ClaudeCodeProvider({
      name: 'a',
      binary: script,
      restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir, coverDirs: [] },
    });
    try {
      const result = await provider.chat([{ role: 'user', content: 'HELLO' }], undefined, {
        restrictedRead: { docs: [{ name: 'brief.md', content: 'DOC-CONTENT' }] },
      });
      expect(result).toContain('HELLO');
      expect(result).toContain('SANDBOXED');
      expect(result).toContain('DOC-CONTENT');
    } finally {
      await provider.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('sandboxes calls even when the caller supplies no docs (empty docs dir)', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const homeDir = join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    const script = join(root, 'fake-claude');
    writeFileSync(script, fakeScript, 'utf8');
    chmodSync(script, 0o755);
    const provider = new ClaudeCodeProvider({
      name: 'a',
      binary: script,
      restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir, coverDirs: [] },
    });
    try {
      const result = await provider.chat([{ role: 'user', content: 'HELLO' }]);
      expect(result).toContain('HELLO');
      expect(result).toContain('SANDBOXED');
      expect(result).not.toContain('DOC-CONTENT');
    } finally {
      await provider.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('falls back to direct mode without restricted-read config', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const script = join(root, 'fake-claude');
    writeFileSync(script, fakeScript, 'utf8');
    chmodSync(script, 0o755);
    const provider = new ClaudeCodeProvider({ name: 'a', binary: script });
    try {
      const result = await provider.chat([{ role: 'user', content: 'DIRECT-HELLO' }]);
      expect(result).toContain('DIRECT-HELLO');
      expect(result).toContain('DIRECT');
    } finally {
      await provider.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});
