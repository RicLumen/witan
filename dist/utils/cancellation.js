import { AsyncLocalStorage } from 'node:async_hooks';
// Also covers callers of frozen v2 code: shared providers and scheduling inherit
// a job's cancellation without requiring changes to the consensus protocol.
const signals = new AsyncLocalStorage();
export function currentSignal(explicit) {
    return explicit ?? signals.getStore();
}
export function withAbortSignal(signal, fn) {
    return signal ? signals.run(signal, fn) : fn();
}
export function withoutAbortSignal(fn) { return signals.exit(fn); }
export function abortError(signal) {
    const error = new Error(signal?.reason instanceof Error ? signal.reason.message : 'Operation cancelled');
    error.name = 'AbortError';
    return error;
}
export function throwIfAborted(signal = currentSignal()) {
    if (signal?.aborted)
        throw abortError(signal);
}
export function abortable(promise, signal = currentSignal()) {
    throwIfAborted(signal);
    if (!signal)
        return promise;
    return new Promise((resolve, reject) => {
        const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(abortError(signal)); };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}
export function delay(ms, signal = currentSignal()) {
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
        const finish = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
        const timer = setTimeout(finish, ms);
        const onAbort = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(abortError(signal));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
