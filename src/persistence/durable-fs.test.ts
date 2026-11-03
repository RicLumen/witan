import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fsyncDir, posixModeMatches } from './durable-fs.js';

describe('fsyncDir', () => {
  it('is a no-op on win32 and does not open the directory', () => {
    const openSync = vi.fn(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    expect(() => fsyncDir('C:\\missing', { platform: 'win32', openSync })).not.toThrow();
    expect(openSync).not.toHaveBeenCalled();
  });

  it('rethrows POSIX fsync errors, including EPERM, and still closes the fd', () => {
    const err = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const closeSync = vi.fn();
    expect(() => fsyncDir('/tmp', {
      platform: 'linux',
      openSync: () => 7,
      fsyncSync: () => { throw err; },
      closeSync,
    })).toThrow(err);
    expect(closeSync).toHaveBeenCalledWith(7);
  });

  it('fsyncs a real directory on POSIX', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-fsync-'));
    try {
      expect(() => fsyncDir(dir, { platform: 'linux' })).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is the directory fsync the commit helper calls', () => {
    const helper = readFileSync(new URL('../auth/commit-helper.mjs', import.meta.url), 'utf8');
    expect(helper).toContain("from '../persistence/fsync-dir.mjs'");
    expect(helper).toContain('fsyncDir(dir)');
    expect(helper).not.toMatch(/openSync\(\s*dir/);
  });
});

describe('posixModeMatches', () => {
  it('skips the mode assertion on win32', () => {
    expect(posixModeMatches(0o666, 0o600, 'win32')).toBe(true);
    expect(posixModeMatches(0o666, 0o700, 'win32')).toBe(true);
    expect(posixModeMatches(0o444, 0o600, 'win32')).toBe(true);
  });

  it('stays fail-closed on POSIX, masking to permission bits', () => {
    expect(posixModeMatches(0o600, 0o600, 'linux')).toBe(true);
    expect(posixModeMatches(0o100600, 0o600, 'linux')).toBe(true);
    expect(posixModeMatches(0o644, 0o600, 'linux')).toBe(false);
    expect(posixModeMatches(0o755, 0o700, 'darwin')).toBe(false);
    expect(posixModeMatches(0o700, 0o700, 'darwin')).toBe(true);
  });
});
