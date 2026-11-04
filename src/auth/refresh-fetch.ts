/**
 * Classify a thrown OAuth refresh fetch.
 *
 * Only a failure that proves the request never reached the token server
 * is temporary: the refresh token is unchanged and the credential stays
 * ready. A reset, a timeout, or an abort after the bytes may have left
 * the process is not that proof, and stays uncertain.
 */
import { AuthError } from './errors.js';

const PRE_SEND_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * undici ProxyAgent rejects CONNECT before it opens the tunnel:
 * `RequestAbortedError` whose message is this sentence. Its code,
 * `UND_ERR_ABORTED`, is also a generic abort, so the code alone is not
 * the signal. Node 24.19's undici includes the status; older undici
 * omitted it. Both sentences are only produced on that path.
 */
const PROXY_CONNECT_BEFORE_TUNNEL = /^Proxy response(?: \(\d+\))? !== 200 when HTTP Tunneling$/;

function isObject(value: unknown): value is { code?: unknown; message?: unknown; cause?: unknown } {
  return typeof value === 'object' && value !== null;
}

export function classifyRefreshFetchFailure(err: unknown, message: string): AuthError {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (isObject(current) && !seen.has(current)) {
    seen.add(current);
    const code = current.code;
    if (typeof code === 'string' && PRE_SEND_CODES.has(code)) {
      return new AuthError('AUTH_TEMPORARY', message);
    }
    if (
      code === 'UND_ERR_ABORTED'
      && typeof current.message === 'string'
      && PROXY_CONNECT_BEFORE_TUNNEL.test(current.message)
    ) {
      return new AuthError('AUTH_TEMPORARY', message);
    }
    current = current.cause;
  }
  return new AuthError('AUTH_REFRESH_UNCERTAIN', message);
}
