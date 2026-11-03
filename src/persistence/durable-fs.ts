/**
 * Durable file primitives (spec: docs/architecture/persistence.md).
 *
 * The crash model includes OS crash / power loss, so a rename alone is
 * not a commit on POSIX: replacements are write-temp → fsync(file) →
 * rename → fsync(dir); appends are write → fsync(file) before the
 * caller may report success, with fsync(dir) when the file is first
 * created. On win32, fsync(dir) is a no-op (see fsyncDir): NTFS journals
 * metadata, and Windows rejects fsync on directory handles.
 */
import {
  chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync,
  readFileSync, renameSync, statSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fsyncDir as fsyncDirImpl } from './fsync-dir.mjs';

export const STATE_FILE_MODE = 0o600;
export const STATE_DIR_MODE = 0o700;

export interface FsyncDirOptions {
  /** Defaults to process.platform. Tests inject a platform. */
  platform?: NodeJS.Platform;
  openSync?: (path: string, flags: string) => number;
  fsyncSync?: (fd: number) => void;
  closeSync?: (fd: number) => void;
}

let tmpCounter = 0;

/**
 * POSIX permission bits. On win32, Node reports 0o666 for a writable
 * file or directory and 0o444 for a read-only one; those bits are not
 * Unix modes. The assertion is skipped there — NTFS ACLs are not
 * checked. POSIX stays fail-closed.
 */
export function posixModeMatches(
  mode: number,
  want: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') return true;
  return (mode & 0o777) === (want & 0o777);
}

function checkMode(path: string, want: number, what: string, platform: NodeJS.Platform = process.platform): void {
  const got = statSync(path).mode;
  if (!posixModeMatches(got, want, platform)) {
    throw new Error(
      `witan state: cannot secure ${what} ${path} (mode ${(got & 0o777).toString(8)}, need ${want.toString(8)}); ` +
      'refusing to write sensitive state into a loosely-permissioned path'
    );
  }
}

/** Directory fsync. No-op on win32; fail-closed on POSIX. See fsync-dir.mjs. */
export function fsyncDir(dir: string, options?: FsyncDirOptions): void {
  fsyncDirImpl(dir, options);
}

/**
 * Create the state directory (and any missing ancestors) with tight
 * permissions. P1-3: every newly created directory's PARENT is
 * fsynced, so the new directory entry itself is durable — without
 * this, a power loss on first run could lose the whole confirmed
 * state tree. On win32 that directory fsync is a no-op (NTFS journals
 * the new entry). P2-5: permissions are enforced, not best-effort, on
 * POSIX: a chmod failure or a mode that cannot be tightened is a hard
 * error. On win32 the mode-bit assertion is skipped (ACLs are not checked).
 */
export function ensureStateDir(dir: string): void {
  const abs = resolve(dir);
  const missing: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    missing.unshift(cur);
    const parent = dirname(cur);
    if (parent === cur) break; // filesystem root — cannot happen for a usable path
    cur = parent;
  }
  mkdirSync(abs, { recursive: true, mode: STATE_DIR_MODE });
  for (const d of missing) {
    chmodSync(d, STATE_DIR_MODE);
    checkMode(d, STATE_DIR_MODE, 'state directory');
  }
  // The state dir itself must be tight even when it pre-existed.
  chmodSync(abs, STATE_DIR_MODE);
  checkMode(abs, STATE_DIR_MODE, 'state directory');
  // Fsync every parent that gained a new child entry (top-down).
  for (const d of missing) fsyncDir(dirname(d));
}

/**
 * P2-5: tighten an existing state file to 0600; throw clearly when it
 * cannot be done. Called at startup for every state file that
 * already exists — `open(..., 'a', 0600)` only sets the mode for
 * files it creates, it never tightens a pre-existing one.
 */
export function tightenFileMode(path: string): void {
  if (!existsSync(path)) return;
  chmodSync(path, STATE_FILE_MODE);
  checkMode(path, STATE_FILE_MODE, 'state file');
}

/** Synchronous atomic replacement with full durability ordering. */
export function writeFileAtomicSync(path: string, text: string): void {
  const dir = dirname(path);
  const tmp = `${path}.tmp-${process.pid}-${++tmpCounter}`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, 'wx', STATE_FILE_MODE);
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
    fsyncDir(dir);
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already failing */ }
    }
    try { unlinkSync(tmp); } catch { /* tmp may not exist */ }
    throw err;
  }
}

/** Synchronous single-line append; the line must include its trailing \n. */
export function appendLineSync(path: string, line: string): void {
  const created = !existsSync(path);
  const fd = openSync(path, 'a', STATE_FILE_MODE);
  try {
    writeFileSync(fd, line, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (created) fsyncDir(dirname(path));
}

export function readFileIfExists(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  return readFileSync(path, 'utf8');
}

/** Truncate a file to an exact byte length (torn-tail repair). */
export function truncateToSync(path: string, bytes: number): void {
  truncateSync(path, bytes);
  const fd = openSync(path, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
