export declare const STATE_FILE_MODE = 384;
export declare function ensureStateDir(dir: string): void;
export declare function fsyncDir(dir: string): void;
/** Synchronous atomic replacement with full durability ordering. */
export declare function writeFileAtomicSync(path: string, text: string): void;
/** Synchronous single-line append; the line must include its trailing \n. */
export declare function appendLineSync(path: string, line: string): void;
export declare function readFileIfExists(path: string): string | undefined;
/** Truncate a file to an exact byte length (torn-tail repair). */
export declare function truncateToSync(path: string, bytes: number): void;
