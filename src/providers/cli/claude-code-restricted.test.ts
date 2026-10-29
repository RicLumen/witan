import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeProvider } from './claude-code.js';
import { SecurityFailure } from '../../admission/security.js';

function probeUnshare(): boolean {
  try {
    execFileSync('unshare', ['--user', '--map-root-user', '--mount', 'true'], { stdio: 'ignore', timeout: 10000 });
    return true;
  } catch (err) {
    // Local dev skips when user namespaces are unavailable. CI sets
    // WITAN_REQUIRE_SANDBOX=1 so a failed probe cannot pass as a skip.
    if (process.env.WITAN_REQUIRE_SANDBOX === '1') {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`WITAN_REQUIRE_SANDBOX=1 but unshare user+mount namespaces are unavailable: ${detail}`);
    }
    return false;
  }
}

// Fake CLI: ignores argv, echoes the stdin prompt, reports whether it runs
// sandboxed (the docs dir exists only inside the sandbox), then reads the
// published doc at the in-sandbox path. No credential needed; proves the
// provider integration path (publish -> wrapper -> run -> cleanup) end to end.
// Shell builtins only. Inside the sandbox /proc/self/exe names this
// script; Ubuntu rust-coreutils would refuse cat/ls as a different binary.
const fakeScript = `#!/bin/sh
printf '%s\\n' "PROMPT-START"
while IFS= read -r line || [ -n "$line" ]; do
  printf '%s\\n' "$line"
done
printf '%s\\n' "PROMPT-END"
if [ -d /tmp/docs ]; then printf '%s\\n' "SANDBOXED"; else printf '%s\\n' "DIRECT"; fi
printf '%s\\n' "DOCS-START"
if [ -f /tmp/docs/brief.md ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\\n' "$line"
  done < /tmp/docs/brief.md
fi
printf '%s\\n' "DOCS-END"
exit 0
`;

describe.skipIf(!probeUnshare())('ClaudeCodeProvider restricted-read mode', () => {
  it('runs sandboxed with exactly the passed docs readable', async () => {
    // Fake binary must live OUTSIDE /tmp: the sandbox binds tempDir over
    // /tmp, hiding any binary stored there. /var/tmp survives the bind.
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const homeDir = join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const script = join(binDir, 'fake-claude');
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

  it('refuses launch when the binary drifts after admission', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const homeDir = join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const script = join(binDir, 'fake-claude');
    writeFileSync(script, fakeScript, 'utf8');
    chmodSync(script, 0o755);
    const provider = new ClaudeCodeProvider({
      name: 'a',
      binary: script,
      restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir, coverDirs: [] },
    });
    try {
      expect(provider.restrictedReadBinding()).toBeDefined();
      writeFileSync(script, '#!/bin/sh\nexit 0\n', 'utf8');
      await expect(provider.chat([{ role: 'user', content: 'HELLO' }], undefined, {
        restrictedRead: { docs: [{ name: 'brief.md', content: 'DOC-CONTENT' }] },
      })).rejects.toThrow(/drifted since admission/);
    } finally {
      await provider.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('refuses launch when the binary is deleted after admission (round-3 item 6a)', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const homeDir = join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    try {
      const provider = new ClaudeCodeProvider({
        name: 'a',
        binary: join(root, 'no-such-claude'),
        restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir, coverDirs: [] },
      });
      try {
        await expect(provider.chat([{ role: 'user', content: 'HELLO' }], undefined, {
          restrictedRead: { docs: [{ name: 'brief.md', content: 'DOC-CONTENT' }] },
        })).rejects.toThrow(SecurityFailure);
      } finally {
        await provider.dispose();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('treats a non-zero CLI exit as an ordinary failure, not a security failure', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const homeDir = join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const script = join(binDir, 'fake-claude');
    writeFileSync(script, '#!/bin/sh\nexit 3\n', 'utf8');
    chmodSync(script, 0o755);
    const provider = new ClaudeCodeProvider({
      name: 'a',
      binary: script,
      restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir, coverDirs: [] },
    });
    try {
      let caught: unknown;
      try {
        await provider.chat([{ role: 'user', content: 'HELLO' }], undefined, {
          restrictedRead: { docs: [{ name: 'brief.md', content: 'DOC-CONTENT' }] },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/exited 3/);
      expect(caught).not.toBeInstanceOf(SecurityFailure);
    } finally {
      await provider.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('sandboxes calls even when the caller supplies no docs (empty docs dir)', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const homeDir = join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const script = join(binDir, 'fake-claude');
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

  it('runs a shim chain whose real binary lives under a covered home (kept dir)', async () => {
    // Production shape: ~/workspace/bin/claude (shim) execs into
    // ~/.npm-global (covered home). The shim's target tree must be kept.
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const homeDir = join(root, 'home');
    const binDir = join(homeDir, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(homeDir, 'secret.txt'), 'HOME-SECRET');
    const real = join(binDir, 'real-claude');
    writeFileSync(real, `#!/bin/sh
printf '%s\\n' "PROMPT-START"
while IFS= read -r line || [ -n "$line" ]; do
  printf '%s\\n' "$line"
done
printf '%s\\n' "PROMPT-END"
printf '%s\\n' "DOCS-START"
if [ -f /tmp/docs/brief.md ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\\n' "$line"
  done < /tmp/docs/brief.md
fi
printf '%s\\n' "DOCS-END"
if [ -r '${homeDir}/secret.txt' ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\\n' "$line"
  done < '${homeDir}/secret.txt'
else
  printf '%s\\n' "SECRET-DENIED"
fi
exit 0
`, 'utf8');
    chmodSync(real, 0o755);
    const shimDir = join(root, 'shim');
    mkdirSync(shimDir, { recursive: true });
    const shim = join(shimDir, 'shim-claude');
    writeFileSync(shim, `#!/bin/sh\nexec ${real} "$@"\n`, 'utf8');
    chmodSync(shim, 0o755);
    const provider = new ClaudeCodeProvider({
      name: 'a',
      binary: shim,
      restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir, coverDirs: [], keepDirs: [binDir] },
    });
    try {
      const result = await provider.chat([{ role: 'user', content: 'HELLO' }], undefined, {
        restrictedRead: { docs: [{ name: 'brief.md', content: 'DOC-CONTENT' }] },
      });
      expect(result).toContain('HELLO');
      expect(result).toContain('DOC-CONTENT');
      expect(result).toContain('SECRET-DENIED');
      expect(result).not.toContain('HOME-SECRET');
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

  it('binds each call to a participant × phase snapshot (P1-3)', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-claude-restricted-test-'));
    const homeDir = join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const script = join(binDir, 'fake-claude');
    writeFileSync(script, fakeScript, 'utf8');
    chmodSync(script, 0o755);
    const provider = new ClaudeCodeProvider({
      name: 'a',
      binary: script,
      restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir, coverDirs: [] },
    });
    try {
      await provider.chat([{ role: 'user', content: 'ONE' }], undefined, {
        restrictedRead: { docs: [{ name: 'brief.md', content: 'DOC-ONE' }], phase: 'deliberate' },
      });
      const first = provider.lastCallSnapshot;
      expect(first).toBeDefined();
      expect(first!.snapshot.participantId).toBe('a');
      expect(first!.snapshot.phase).toBe('deliberate');
      expect(first!.snapshot.manifestId).toBe(first!.manifest.id);
      expect(first!.manifest.entries).toEqual([{ name: 'brief.md', bytes: 7, sha256: expect.any(String) }]);
      // A new call with different docs is a legitimate new publication:
      // new manifest, new snapshot id, same participant × phase binding.
      await provider.chat([{ role: 'user', content: 'TWO' }], undefined, {
        restrictedRead: { docs: [{ name: 'brief.md', content: 'DOC-TWO' }], phase: 'deliberate' },
      });
      const second = provider.lastCallSnapshot;
      expect(second!.snapshot.snapshotId).not.toBe(first!.snapshot.snapshotId);
      expect(second!.manifest.id).not.toBe(first!.manifest.id);
      expect(second!.snapshot.participantId).toBe('a');
      expect(second!.snapshot.phase).toBe('deliberate');
    } finally {
      await provider.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});
