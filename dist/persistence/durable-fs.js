/**
 * Durable file primitives (spec: docs/architecture/persistence.md).
 *
 * The crash model includes OS crash / power loss, so a rename alone is
 * not a commit: replacements are write-temp → fsync(file) → rename →
 * fsync(dir); appends are write → fsync(file) before the caller may
 * report success, with fsync(dir) when the file is first created.
 */
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, truncateSync, unlinkSync, writeFileSync, } from 'node:fs';
import { dirname } from 'node:path';
export const STATE_FILE_MODE = 0o600;
let tmpCounter = 0;
export function ensureStateDir(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        chmodSync(dir, 0o700);
    }
    catch {
        // Best effort: a pre-existing dir with other perms is the user's call.
    }
}
export function fsyncDir(dir) {
    const fd = openSync(dir, 'r');
    try {
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
}
/** Synchronous atomic replacement with full durability ordering. */
export function writeFileAtomicSync(path, text) {
    const dir = dirname(path);
    const tmp = `${path}.tmp-${process.pid}-${++tmpCounter}`;
    let fd;
    try {
        fd = openSync(tmp, 'wx', STATE_FILE_MODE);
        writeFileSync(fd, text, 'utf8');
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(tmp, path);
        fsyncDir(dir);
    }
    catch (err) {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { /* already failing */ }
        }
        try {
            unlinkSync(tmp);
        }
        catch { /* tmp may not exist */ }
        throw err;
    }
}
/** Synchronous single-line append; the line must include its trailing \n. */
export function appendLineSync(path, line) {
    const created = !existsSync(path);
    const fd = openSync(path, 'a', STATE_FILE_MODE);
    try {
        writeFileSync(fd, line, 'utf8');
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
    if (created)
        fsyncDir(dirname(path));
}
export function readFileIfExists(path) {
    if (!existsSync(path))
        return undefined;
    return readFileSync(path, 'utf8');
}
/** Truncate a file to an exact byte length (torn-tail repair). */
export function truncateToSync(path, bytes) {
    truncateSync(path, bytes);
    const fd = openSync(path, 'r+');
    try {
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
}
