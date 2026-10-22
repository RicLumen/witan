/**
 * Durable file primitives (spec: docs/architecture/persistence.md).
 *
 * The crash model includes OS crash / power loss, so a rename alone is
 * not a commit: replacements are write-temp → fsync(file) → rename →
 * fsync(dir); appends are write → fsync(file) before the caller may
 * report success, with fsync(dir) when the file is first created.
 */
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, truncateSync, unlinkSync, writeFileSync, } from 'node:fs';
import { dirname, resolve } from 'node:path';
export const STATE_FILE_MODE = 0o600;
export const STATE_DIR_MODE = 0o700;
let tmpCounter = 0;
function checkMode(path, want, what) {
    const got = statSync(path).mode & 0o777;
    if (got !== want) {
        throw new Error(`witan state: cannot secure ${what} ${path} (mode ${got.toString(8)}, need ${want.toString(8)}); ` +
            'refusing to write sensitive state into a loosely-permissioned path');
    }
}
/**
 * Create the state directory (and any missing ancestors) with tight
 * permissions. P1-3: every newly created directory's PARENT is
 * fsynced, so the new directory entry itself is durable — without
 * this, a power loss on first run could lose the whole confirmed
 * state tree. P2-5: permissions are enforced, not best-effort: a
 * chmod failure or a mode that cannot be tightened is a hard error.
 */
export function ensureStateDir(dir) {
    const abs = resolve(dir);
    const missing = [];
    let cur = abs;
    while (!existsSync(cur)) {
        missing.unshift(cur);
        const parent = dirname(cur);
        if (parent === cur)
            break; // filesystem root — cannot happen for a usable path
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
    for (const d of missing)
        fsyncDir(dirname(d));
}
/**
 * P2-5: tighten an existing state file to 0600; throw clearly when it
 * cannot be done. Called at startup for every state file that
 * already exists — `open(..., 'a', 0600)` only sets the mode for
 * files it creates, it never tightens a pre-existing one.
 */
export function tightenFileMode(path) {
    if (!existsSync(path))
        return;
    chmodSync(path, STATE_FILE_MODE);
    checkMode(path, STATE_FILE_MODE, 'state file');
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
