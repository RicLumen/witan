export declare const STATE_FILE_MODE = 384;
export declare const STATE_DIR_MODE = 448;
export interface FsyncDirOptions {
    /** Defaults to process.platform. Tests inject a platform. */
    platform?: NodeJS.Platform;
    openSync?: (path: string, flags: string) => number;
    fsyncSync?: (fd: number) => void;
    closeSync?: (fd: number) => void;
}
/**
 * POSIX permission bits. On win32, Node reports 0o666 for a writable
 * file or directory and 0o444 for a read-only one; those bits are not
 * Unix modes. The assertion is skipped there — NTFS ACLs are not
 * checked. POSIX stays fail-closed.
 */
export declare function posixModeMatches(mode: number, want: number, platform?: NodeJS.Platform): boolean;
/** Directory fsync. No-op on win32; fail-closed on POSIX. See fsync-dir.mjs. */
export declare function fsyncDir(dir: string, options?: FsyncDirOptions): void;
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
export declare function ensureStateDir(dir: string): void;
/**
 * P2-5: tighten an existing state file to 0600; throw clearly when it
 * cannot be done. Called at startup for every state file that
 * already exists — `open(..., 'a', 0600)` only sets the mode for
 * files it creates, it never tightens a pre-existing one.
 */
export declare function tightenFileMode(path: string): void;
/** Synchronous atomic replacement with full durability ordering. */
export declare function writeFileAtomicSync(path: string, text: string): void;
/** Synchronous single-line append; the line must include its trailing \n. */
export declare function appendLineSync(path: string, line: string): void;
export declare function readFileIfExists(path: string): string | undefined;
/** Truncate a file to an exact byte length (torn-tail repair). */
export declare function truncateToSync(path: string, bytes: number): void;
