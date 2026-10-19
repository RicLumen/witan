export declare function currentSignal(explicit?: AbortSignal): AbortSignal | undefined;
export declare function withAbortSignal<T>(signal: AbortSignal | undefined, fn: () => T): T;
export declare function withoutAbortSignal<T>(fn: () => T): T;
export declare function abortError(signal?: AbortSignal): Error;
export declare function throwIfAborted(signal?: AbortSignal | undefined): void;
export declare function abortable<T>(promise: Promise<T>, signal?: AbortSignal | undefined): Promise<T>;
export declare function delay(ms: number, signal?: AbortSignal | undefined): Promise<void>;
