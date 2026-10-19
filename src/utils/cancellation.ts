import { AsyncLocalStorage } from 'node:async_hooks';

// Also covers callers of frozen v2 code: shared providers and scheduling inherit
// a job's cancellation without requiring changes to the consensus protocol.
const signals = new AsyncLocalStorage<AbortSignal>();

export function currentSignal(explicit?: AbortSignal): AbortSignal | undefined {
  return explicit ?? signals.getStore();
}

export function withAbortSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return signal ? signals.run(signal, fn) : fn();
}

export function withoutAbortSignal<T>(fn: () => T): T { return signals.exit(fn); }

export function abortError(signal?: AbortSignal): Error {
  const error = new Error(signal?.reason instanceof Error ? signal.reason.message : 'Operation cancelled');
  error.name = 'AbortError';
  return error;
}

export function throwIfAborted(signal = currentSignal()): void {
  if (signal?.aborted) throw abortError(signal);
}

export function abortable<T>(promise: Promise<T>, signal = currentSignal()): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(abortError(signal)); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function delay(ms: number, signal = currentSignal()): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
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
