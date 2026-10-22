export declare function resolveStateDir(env?: NodeJS.ProcessEnv): string;
export declare function isVolatileOptIn(env?: NodeJS.ProcessEnv): boolean;
export declare class StateLock {
    private readonly lockPath;
    private readonly pid;
    private released;
    private constructor();
    static acquire(dir: string): StateLock;
    release(): void;
}
