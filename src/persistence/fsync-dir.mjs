import { closeSync, fsyncSync, openSync } from 'node:fs';

/**
 * Durably commit a directory's entries (a new child, or a rename).
 *
 * On win32 this is a no-op. Windows does not support fsync on a
 * directory handle: opening the directory and calling fsyncSync fails
 * with EPERM, and opening the directory itself can fail with EISDIR
 * or EPERM. NTFS journals metadata, so rename durability on win32 does
 * not need a directory fsync. POSIX stays fail-closed: EPERM and every
 * other error from open or fsync propagate to the caller.
 *
 * This file is plain JS so both durable-fs.ts and the dependency-free
 * commit helper call the same function from src/ and from dist/.
 *
 * @param {string} dir
 * @param {{
 *   platform?: NodeJS.Platform,
 *   openSync?: (path: string, flags: string) => number,
 *   fsyncSync?: (fd: number) => void,
 *   closeSync?: (fd: number) => void,
 * }} [options]
 */
export function fsyncDir(dir, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return;
  const open = options.openSync ?? openSync;
  const fsync = options.fsyncSync ?? fsyncSync;
  const close = options.closeSync ?? closeSync;
  const fd = open(dir, 'r');
  try {
    fsync(fd);
  } finally {
    close(fd);
  }
}
