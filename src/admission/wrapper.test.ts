import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { killAllCliChildren, liveCliChildCount } from '../providers/cli/base.js';
import {
  buildSandboxEnv,
  buildSandboxScript,
  buildUnshareArgs,
  classifyRestrictedReadEnd,
  findUnshare,
  preferStopReason,
  RestrictedReadSetupError,
  runRestrictedRead,
  shellQuote,
  withCleanupSuffix,
  type WrapperLayout,
} from './wrapper.js';
import { SecurityFailure } from './security.js';
import { createManifest } from './manifest.js';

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
const hasBackend = probeUnshare();

describe('preferStopReason', () => {
  it('replaces an abort with a later SecurityFailure and keeps any other first reason', () => {
    const abort = new Error('cancelled');
    abort.name = 'AbortError';
    const security = new SecurityFailure('stdout cap');
    expect(preferStopReason(abort, security)).toBe(security);
    expect(preferStopReason(security, abort)).toBe(security);
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    expect(preferStopReason(timeout, security)).toBe(timeout);
    expect(preferStopReason(undefined, abort)).toBe(abort);
  });
});

describe('classifyRestrictedReadEnd (round-8 items P2-1/P2-2)', () => {
  const epipe = (message = 'restricted-read stdin error: write EPIPE'): Error => {
    const e = new Error(message);
    (e as { code?: string }).code = 'EPIPE';
    return e;
  };
  const eio = (): Error => {
    const e = new Error('restricted-read failed to write prompt: host write EIO');
    (e as { code?: string }).code = 'EIO';
    return e;
  };

  it('without the marker, stdin EPIPE is a setup failure and other transport errors stay ordinary', () => {
    // EPIPE means the read end vanished: pre-marker, the setup script
    // never closes stdin, so the child went away before setup
    // completed — regardless of exit timing, grace, or signals.
    expect(() => classifyRestrictedReadEnd(epipe(), false)).toThrow(RestrictedReadSetupError);
    // A wrapped EPIPE whose code was lost still matches via the
    // stdin-prefix-bounded message fallback.
    expect(() => classifyRestrictedReadEnd(new Error('restricted-read stdin error: write EPIPE'), false))
      .toThrow(RestrictedReadSetupError);
    // A host write fault (EIO) while the child may still be alive is
    // ordinary, not an integrity failure.
    expect(() => classifyRestrictedReadEnd(eio(), false)).toThrow(eio());
    // An unrelated error merely mentioning EPIPE does not match.
    expect(() => classifyRestrictedReadEnd(new Error('previous EPIPE ignored, now failing'), false))
      .toThrow('previous EPIPE ignored, now failing');
    expect(() => classifyRestrictedReadEnd(undefined, false)).toThrow(RestrictedReadSetupError);
  });

  it('an explicit non-EPIPE code wins over a message mentioning EPIPE (round-9 item P3)', () => {
    const conflict = new Error('restricted-read stdin error: write EIO; previous EPIPE');
    (conflict as { code?: string }).code = 'EIO';
    expect(() => classifyRestrictedReadEnd(conflict, false)).toThrow(conflict);
  });

  it('a cleanup reconstruction preserves the errno code, so the EPIPE chain still classifies (round-9 item P2)', () => {
    // The reviewer's chain: code-only EPIPE ('broken transport', no
    // literal EPIPE in the message) + a cleanup failure. Without code
    // preservation the wrapped error would lose its setup-failure
    // evidence and downgrade to ordinary.
    const codeOnly = new Error('broken transport');
    (codeOnly as { code?: string }).code = 'EPIPE';
    const afterCleanup = withCleanupSuffix(codeOnly, 'cleanup failed: permission denied');
    expect((afterCleanup as { code?: string }).code).toBe('EPIPE');
    expect(afterCleanup.message).toContain('broken transport');
    expect(afterCleanup.message).toContain('cleanup failed: permission denied');
    expect(() => classifyRestrictedReadEnd(afterCleanup, false)).toThrow(RestrictedReadSetupError);
  });

  it('a host timeout, a pause, or a security/setup failure keeps its class; the marker preserves any failure', () => {
    const timeout = new Error('restricted-read timed out after 1000ms');
    timeout.name = 'TimeoutError';
    expect(() => classifyRestrictedReadEnd(timeout, false)).toThrow(timeout);
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    expect(() => classifyRestrictedReadEnd(abort, false)).toThrow(abort);
    const security = new SecurityFailure('breach');
    expect(() => classifyRestrictedReadEnd(security, false)).toThrow(security);
    const setup = new RestrictedReadSetupError('spawn failed');
    expect(() => classifyRestrictedReadEnd(setup, false)).toThrow(setup);
    const ordinary = new Error('plain failure');
    expect(() => classifyRestrictedReadEnd(ordinary, true)).toThrow(ordinary);
    expect(() => classifyRestrictedReadEnd(epipe(), true)).toThrow(epipe());
    expect(() => classifyRestrictedReadEnd(undefined, true)).not.toThrow();
  });
});

describe('withCleanupSuffix (round-5 item P2)', () => {
  it('preserves SecurityFailure, SetupError, AbortError and TimeoutError classes', () => {
    expect(withCleanupSuffix(new SecurityFailure('breach'), 'cleanup failed: x')).toBeInstanceOf(SecurityFailure);
    expect(withCleanupSuffix(new RestrictedReadSetupError('spawn'), 'cleanup failed: x')).toBeInstanceOf(RestrictedReadSetupError);
    const aborted = withCleanupSuffix(Object.assign(new Error('paused'), { name: 'AbortError' }), 'cleanup failed: x');
    expect(aborted.name).toBe('AbortError');
    const timedOut = withCleanupSuffix(Object.assign(new Error('timed out'), { name: 'TimeoutError' }), 'cleanup failed: x');
    expect(timedOut.name).toBe('TimeoutError');
    expect(timedOut).not.toBeInstanceOf(SecurityFailure);
    const plain = withCleanupSuffix(new Error('boom'), 'cleanup failed: x');
    expect(plain.name).toBe('Error');
    expect(plain.message).toContain('boom');
    expect(plain.message).toContain('cleanup failed: x');
  });
});

describe('shellQuote', () => {
  it('single-quotes words and escapes embedded quotes', () => {
    expect(shellQuote('simple')).toBe(`'simple'`);
    expect(shellQuote(`{"mcpServers":{}}`)).toBe(`'{"mcpServers":{}}'`);
    expect(shellQuote(`a'b`)).toBe(`'a'\\''b'`);
  });
});

describe('buildSandboxScript', () => {
  const layout: WrapperLayout = {
    docsDir: '/tmp/call-docs',
    tempDir: '/tmp/call-tmp',
    homeDir: '/home/user',
    coverDirs: ['/home/user/repo', '/home/user/.witan'],
    binaryDir: '/usr/bin',
  };
  it('covers sensitive trees, re-binds binary and docs read-only in two steps, and rbinds temp over /tmp', () => {
    const script = buildSandboxScript(layout, '/usr/bin/claude', ['--print', '--tools', 'Read']);
    const order = ['tmpfs \'/home/user\'', 'tmpfs \'/home/user/repo\'', 'tmpfs \'/home/user/.witan\'',
      '--bind \'/usr/bin\' \'/usr/bin\'', 'remount,ro,bind \'/usr/bin\'',
      '--bind \'/tmp/call-docs\' \'/tmp/call-tmp/docs\'', 'remount,ro,bind \'/tmp/call-tmp/docs\'',
      '--rbind \'/tmp/call-tmp\' /tmp', '--bind /proc/$$/statm', 'tmpfs /proc', `--rbind '/tmp/fakeproc' /proc`,
      'tmpfs /dev/shm',
      `cd '/tmp/docs'`, `exec '/usr/bin/claude'`];
    let last = -1;
    for (const fragment of order) {
      const index = script.indexOf(fragment);
      expect(index).toBeGreaterThan(last);
      last = index;
    }
    expect(script).toContain(`'--tools' 'Read'`);
  });

  it('does not run coreutils after the fake /proc is mounted', () => {
    // Ubuntu rust-coreutils exits when readlink(/proc/self/exe) names
    // another binary. The static exe symlink names the CLI, so the tail
    // after the rbind must be shell builtins and mount(8) only.
    const manifest = createManifest([{ name: 'brief.md', content: 'DOC' }]);
    const script = buildSandboxScript(layout, '/usr/bin/claude', ['--print'], manifest);
    expect(script).toContain('digest=$(sha256sum ');
    expect(script).toContain('"${digest%% *}"');
    expect(script).not.toContain('cut ');
    expect(script).not.toContain('ln -sfn');
    expect(script).toContain("rm -f '/tmp/fakeproc/self/cwd'");
    expect(script).toContain("ln -s '/tmp/docs' '/tmp/fakeproc/self/cwd'");
    expect(script).toContain("ln -s '/usr/bin/claude' '/tmp/fakeproc/self/exe'");
    const marker = "--rbind '/tmp/fakeproc' /proc";
    const pivot = script.lastIndexOf(marker);
    expect(pivot).toBeGreaterThan(-1);
    const tail = script.slice(pivot + marker.length);
    for (const word of ['touch', 'ln', 'rm', 'mkdir', 'sha256sum', 'cut', 'cat', 'ls', 'readlink', 'head']) {
      expect(tail).not.toMatch(new RegExp(`\\b${word}\\b`));
    }
    expect(tail).toContain(": > '/tmp/.setup-ok'");
    expect(tail).toContain("exec '/usr/bin/claude'");
  });

  it('keeps listed subtrees read-only after covering, in order', () => {
    const script = buildSandboxScript({ ...layout, keepDirs: ['/home/user/.npm-global'] }, '/usr/bin/claude', ['--print']);
    const order = ['--bind \'/home/user/.npm-global\' \'/tmp/call-tmp/.keep-0\'',
      // P1-5: the staging path itself is remounted RO, not just the target.
      'remount,ro,bind \'/tmp/call-tmp/.keep-0\'',
      'tmpfs \'/home/user\'', '--bind \'/tmp/call-tmp/.keep-0\' \'/home/user/.npm-global\'',
      'remount,ro,bind \'/home/user/.npm-global\'', '--bind \'/usr/bin\' \'/usr/bin\'',
      '--rbind \'/tmp/call-tmp\' /tmp', '--bind /proc/$$/statm', 'tmpfs /proc', `--rbind '/tmp/fakeproc' /proc`];
    let last = -1;
    for (const fragment of order) {
      const index = script.indexOf(fragment);
      expect(index).toBeGreaterThan(last);
      last = index;
    }
  });
  it('builds unshare argv with namespaces and kill-child (no pid ns: maps binds need it)', () => {
    const args = buildUnshareArgs(layout, '/usr/bin/claude', ['--print']);
    expect(args.slice(0, 4)).toEqual(['--user', '--map-root-user', '--mount', '--kill-child']);
    expect(args[4]).toBe('/bin/sh');
    expect(args[6]).toContain(`exec '/usr/bin/claude'`);
  });

  it('scrubs env to an allowlist with no credentials', () => {
    const env = buildSandboxEnv(layout, 'ANTHROPIC_BASE_URL', 'http://127.0.0.1:9');
    expect(env).toMatchObject({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/call-tmp', TMPDIR: '/tmp', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' });
    expect(Object.keys(env).sort()).toEqual(['ANTHROPIC_BASE_URL', 'HOME', 'LANG', 'PATH', 'TMPDIR']);
  });

  it('refuses extraEnv that overrides HOME or the proxy variable', () => {
    expect(() => buildSandboxEnv(layout, 'ANTHROPIC_BASE_URL', 'http://127.0.0.1:9', { HOME: '/evil' })).toThrow(RestrictedReadSetupError);
    expect(() => buildSandboxEnv(layout, 'ANTHROPIC_BASE_URL', 'http://127.0.0.1:9', { ANTHROPIC_BASE_URL: 'http://evil' })).toThrow(/ANTHROPIC_BASE_URL/);
    const env = buildSandboxEnv(layout, 'ANTHROPIC_BASE_URL', 'http://127.0.0.1:9', { LANG_IS_NOT_RESERVED: 'x' });
    expect(env.LANG_IS_NOT_RESERVED).toBe('x');
    expect(env.HOME).toBe('/tmp/call-tmp');
  });

  it('refuses to run without an explicit proxy env var', async () => {
    await expect(runRestrictedRead({
      binary: '/bin/true', args: [], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: '',
    })).rejects.toThrow(/proxyEnvVar/);
  });
});

// Real boundary tests: no model credential needed (trivial binaries only).
// Skip where the backend is absent or user namespaces are disabled,
// unless WITAN_REQUIRE_SANDBOX=1, which fails the probe instead.
describe.skipIf(!hasBackend)('runRestrictedRead boundary', () => {
  it('reads published docs but not covered home files, and sees a fresh /tmp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'witan-wrapper-test-'));
    const fakeHome = join(root, 'home');
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(join(docsDir, 'brief.md'), 'ALLOWED-DOC');
    writeFileSync(join(fakeHome, 'secret.txt'), 'COVERED-SECRET');
    const layout: WrapperLayout = { docsDir, tempDir, homeDir: fakeHome, coverDirs: [], binaryDir: '/usr/bin' };
    try {
      expect(findUnshare()).not.toBeNull();
      const allowed = await runRestrictedRead({ binary: '/usr/bin/cat', args: ['/tmp/docs/brief.md'], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
      expect(allowed.code).toBe(0);
      expect(allowed.output).toContain('ALLOWED-DOC');
      const denied = await runRestrictedRead({ binary: '/usr/bin/cat', args: [join(fakeHome, 'secret.txt')], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
      expect(denied.code).not.toBe(0);
      const hostPath = await runRestrictedRead({ binary: '/usr/bin/cat', args: [join(docsDir, 'brief.md')], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
      expect(hostPath.code).not.toBe(0);
      const writeAttempt = await runRestrictedRead({ binary: '/usr/bin/tee', args: ['/tmp/docs/evil.txt'], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
      expect(writeAttempt.code).not.toBe(0);
      const tmpList = await runRestrictedRead({ binary: '/usr/bin/ls', args: ['/tmp'], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
      expect(tmpList.code).toBe(0);
      expect(tmpList.output).toContain('docs');
      expect(tmpList.output).not.toContain('secret.txt');
      const docsList = await runRestrictedRead({ binary: '/usr/bin/ls', args: ['/tmp/docs'], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
      expect(docsList.code).toBe(0);
      expect(docsList.output).toContain('brief.md');
      expect(docsList.output).not.toContain('evil.txt');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('passes the prompt via stdin to the sandboxed process', async () => {
    const root = mkdtempSync(join(tmpdir(), 'witan-wrapper-test-'));
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(join(docsDir, 'brief.md'), 'ALLOWED-DOC');
    const layout: WrapperLayout = { docsDir, tempDir, homeDir: join(root, 'home'), coverDirs: [], binaryDir: '/usr/bin' };
    mkdirSync(layout.homeDir, { recursive: true });
    try {
      const result = await runRestrictedRead({ binary: '/usr/bin/cat', args: [], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL', prompt: 'HELLO-PROMPT' });
      expect(result.code).toBe(0);
      expect(result.output).toContain('HELLO-PROMPT');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('a setup failure (manifest mismatch, no marker) with a large prompt is a setup failure, not an ordinary EPIPE (round-6 item P2)', async () => {
    // The reviewer's repro: EPIPE arrives BEFORE Node delivers the
    // exit event, so a stop-time exit snapshot misread the self-failed
    // child as "still alive" and demoted its setup failure. Judging by
    // the final exit state (exitCode set, no marker) must yield a
    // setup failure. Manifest verification runs before the marker
    // touch, so a tampered manifest forces the no-marker exit-125
    // path even in an environment where the sandbox starts fine.
    const root = mkdtempSync(join('/var/tmp', 'witan-wrapper-test-'));
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    const homeDir = join(root, 'home');
    for (const d of [docsDir, tempDir, homeDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(docsDir, 'brief.md'), 'ALLOWED-DOC');
    const layout: WrapperLayout = { docsDir, tempDir, homeDir, coverDirs: [], binaryDir: '/usr/bin' };
    const tampered = createManifest([{ name: 'brief.md', content: 'TAMPERED' }]);
    try {
      await expect(runRestrictedRead({ binary: '/usr/bin/cat', args: [], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL', prompt: 'x'.repeat(1024 * 1024), manifest: tampered }))
        .rejects.toThrow(RestrictedReadSetupError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('a SIGTERM-ignoring child is SIGKILLed and the pause stays an AbortError (round-4 item P2)', async () => {
    // Without the signalCode check, terminate() misjudges the
    // SIGKILLed child (exitCode null) as unreaped and throws; stop()
    // then wrapped the AbortError in a plain Error, turning a pause
    // into an ordinary failure.
    const root = mkdtempSync(join('/var/tmp', 'witan-wrapper-test-'));
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    const binDir = join(root, 'bin');
    const homeDir = join(root, 'home');
    for (const d of [docsDir, tempDir, binDir, homeDir]) mkdirSync(d, { recursive: true });
    const script = join(binDir, 'stubborn');
    // No coreutils child: Ubuntu rust-coreutils refuses to run when the
    // static /proc/self/exe names this script rather than cat/sleep.
    writeFileSync(script, '#!/bin/sh\ntrap \'\' TERM\nwhile :; do :; done\n', 'utf8');
    chmodSync(script, 0o755);
    const layout: WrapperLayout = { docsDir, tempDir, homeDir, coverDirs: [], binaryDir: binDir };
    const controller = new AbortController();
    try {
      setTimeout(() => controller.abort(), 500);
      const err = await runRestrictedRead({ binary: script, args: [], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL', prompt: 'PROMPT', signal: controller.signal }).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err).not.toBeNull();
      expect(err!.name).toBe('AbortError');
      expect(err!.message).not.toContain('could not be reaped');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('re-binds kept subtrees of a covered home, but not the rest', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-wrapper-test-'));
    const fakeHome = join(root, 'home');
    const kept = join(fakeHome, 'kept');
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    mkdirSync(kept, { recursive: true });
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(join(kept, 'file.txt'), 'KEPT-CONTENT');
    writeFileSync(join(fakeHome, 'secret.txt'), 'COVERED-SECRET');
    const layout: WrapperLayout = { docsDir, tempDir, homeDir: fakeHome, coverDirs: [], binaryDir: '/usr/bin', keepDirs: [kept] };
    try {
      const keptRun = await runRestrictedRead({ binary: '/usr/bin/cat', args: [join(kept, 'file.txt')], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
      expect(keptRun.code).toBe(0);
      expect(keptRun.output).toContain('KEPT-CONTENT');
      const secretRun = await runRestrictedRead({ binary: '/usr/bin/cat', args: [join(fakeHome, 'secret.txt')], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
      expect(secretRun.code).not.toBe(0);
      expect(secretRun.output).not.toContain('COVERED-SECRET');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('exposes a minimal fake /proc (own statm/maps/cgroup + sys vm), not host processes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'witan-wrapper-test-'));
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    const layout: WrapperLayout = { docsDir, tempDir, homeDir: join(root, 'home'), coverDirs: [], binaryDir: '/usr/bin' };
    mkdirSync(layout.homeDir, { recursive: true });
    // Each probe is that utility itself. A shell that then execs ls/head/cat
    // would fail Ubuntu's rust-coreutils check: /proc/self/exe names the
    // shell, not the child. Direct exec matches the static exe symlink.
    const run = (binary: string, args: string[]) => runRestrictedRead({ binary, args, layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
    try {
      const listing = await run('/usr/bin/ls', ['/proc']);
      expect(listing.code).toBe(0);
      expect(listing.output.trim().split(/\s+/).sort()).toEqual(['self', 'sys']);
      const statm = await run('/usr/bin/head', ['-c', '20', '/proc/self/statm']);
      expect(statm.code).toBe(0);
      expect(statm.output.trim()).toMatch(/^\d+ \d+/);
      const over = await run('/usr/bin/cat', ['/proc/sys/vm/overcommit_memory']);
      expect(over.code).toBe(0);
      expect(over.output.trim()).toMatch(/^[01]$/);
      const cwd = await run('/usr/bin/readlink', ['/proc/self/cwd']);
      expect(cwd.code).toBe(0);
      expect(cwd.output).toContain('/tmp/docs');
      const exe = await run('/usr/bin/readlink', ['/proc/self/exe']);
      expect(exe.code).toBe(0);
      expect(exe.output.trim()).toBe('/usr/bin/readlink');
      // Same temp dir again: rm -f must replace the exe symlink, not follow it.
      const exeAgain = await run('/usr/bin/readlink', ['/proc/self/exe']);
      expect(exeAgain.code).toBe(0);
      expect(exeAgain.output.trim()).toBe('/usr/bin/readlink');
      const self = await run('/usr/bin/ls', ['/proc/self']);
      expect(self.code).toBe(0);
      expect(self.output).toContain('fd');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it('fails closed on keepDirs that re-expose covered trees or do not exist', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-wrapper-test-'));
    const fakeHome = join(root, 'home');
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    const base: WrapperLayout = { docsDir, tempDir, homeDir: fakeHome, coverDirs: [], binaryDir: '/usr/bin' };
    try {
      await expect(runRestrictedRead({ binary: '/usr/bin/true', args: [], layout: { ...base, keepDirs: [fakeHome] }, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' }))
        .rejects.toThrow(/must not contain/);
      await expect(runRestrictedRead({ binary: '/usr/bin/true', args: [], layout: { ...base, keepDirs: [join(root, 'missing')] }, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' }))
        .rejects.toThrow(/does not exist/);
      // binaryDir containing a covered tree would shadow the cover (plain
      // binds do not replicate submounts): fail closed, do not run blind.
      await expect(runRestrictedRead({ binary: '/usr/bin/true', args: [], layout: { ...base, binaryDir: root }, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' }))
        .rejects.toThrow(/must not contain covered/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('registers the sandbox child so killAllCliChildren reaps it', async () => {
    const root = mkdtempSync(join('/var/tmp', 'witan-wrapper-test-'));
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    const homeDir = join(root, 'home');
    for (const d of [docsDir, tempDir, homeDir]) mkdirSync(d, { recursive: true });
    const layout: WrapperLayout = { docsDir, tempDir, homeDir, coverDirs: [], binaryDir: '/bin' };
    expect(liveCliChildCount()).toBe(0);
    const pending = runRestrictedRead({ binary: '/bin/sleep', args: ['30'], layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL' });
    try {
      expect(liveCliChildCount()).toBe(1);
      await killAllCliChildren();
      const err = await pending.then(() => null, (e: unknown) => e as Error);
      expect(err).not.toBeNull();
      expect(err!.name).toBe('AbortError');
      expect(liveCliChildCount()).toBe(0);
    } finally {
      await killAllCliChildren().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});

describe.skipIf(!hasBackend)('runRestrictedRead spawn-time manifest verification (P1-3)', () => {
  it('runs when staged docs match the manifest, aborts before exec on mismatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'witan-wrapper-test-'));
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(join(docsDir, 'brief.md'), 'DOC-CONTENT', 'utf8');
    const layout: WrapperLayout = { docsDir, tempDir, homeDir: join(root, 'home'), coverDirs: [], binaryDir: '/bin' };
    mkdirSync(layout.homeDir, { recursive: true });
    const { createManifest } = await import('./manifest.js');
    const good = createManifest([{ name: 'brief.md', content: 'DOC-CONTENT' }]);
    const tampered: typeof good = { ...good, entries: [{ name: 'brief.md', bytes: 11, sha256: 'deadbeef' }] };
    try {
      const ok = await runRestrictedRead({
        binary: '/bin/sh', args: ['-c', 'echo MARKER-RAN'],
        layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL', manifest: good,
      });
      expect(ok.code).toBe(0);
      expect(ok.output).toContain('MARKER-RAN');
      // Same staged docs, tampered manifest: the setup script aborts BEFORE
      // exec (no setup-ok marker), so runRestrictedRead rejects with a
      // setup error — the marker, not the exit code, is the signal.
      await expect(runRestrictedRead({
        binary: '/bin/sh', args: ['-c', 'echo MARKER-RAN'],
        layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL', manifest: tampered,
      })).rejects.toThrow(RestrictedReadSetupError);
      // A CLI that itself exits 125 after a successful setup is an
      // ordinary result, not a setup failure: the marker is present.
      const own125 = await runRestrictedRead({
        binary: '/bin/sh', args: ['-c', 'exit 125'],
        layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL', manifest: good,
      });
      expect(own125.code).toBe(125);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});

describe.skipIf(!hasBackend)('runRestrictedRead output caps (P2)', () => {
  it('kills a runaway stdout producer and surfaces a cap error, never silent truncation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'witan-wrapper-test-'));
    const docsDir = join(root, 'docs');
    const tempDir = join(root, 'tmp');
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    const layout: WrapperLayout = { docsDir, tempDir, homeDir: join(root, 'home'), coverDirs: [], binaryDir: '/usr/bin' };
    mkdirSync(layout.homeDir, { recursive: true });
    try {
      await expect(runRestrictedRead({
        binary: '/usr/bin/yes', args: [],
        layout, proxyUrl: 'http://127.0.0.1:9', proxyEnvVar: 'ANTHROPIC_BASE_URL',
      })).rejects.toThrow(/stdout exceeded .* byte cap/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});
