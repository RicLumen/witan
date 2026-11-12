/**
 * Distinguish "nothing accepted the socket" from an upstream HTTP error.
 *
 * DNS failure, connection refused, and a timeout before any HTTP status
 * are local-unreachable. They are not `upstream_error`: the peer never
 * returned a response to classify.
 */
import { connect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

const CONNECT_CODES = new Set([
  'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL',
  'ENETDOWN', 'EHOSTDOWN', 'UND_ERR_CONNECT_TIMEOUT',
]);
const INTERRUPTED_CODES = new Set([
  'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'EPROTO', 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
]);

function* errorChain(error: unknown): Generator<{ code?: unknown; name?: unknown; cause?: unknown }> {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    const current = error as { code?: unknown; name?: unknown; cause?: unknown };
    yield current;
    error = current.cause;
  }
}

/** Include wrapper and underlying codes, without looping on cyclic causes. */
export function errorCauseCodes(error: unknown): string[] {
  return [...errorChain(error)].flatMap(({ code }) => typeof code === 'string' ? [code] : []);
}

export function classifyTransportFailure(error: unknown): 'connect' | 'interrupted' | 'aborted' | 'unknown' {
  const codes = errorCauseCodes(error);
  if ([...errorChain(error)].some(({ name }) => name === 'AbortError') ||
      codes.some((code) => code === 'ABORT_ERR' || code === 'ERR_ABORTED')) return 'aborted';
  // An explicit interruption takes precedence over a less specific wrapper.
  if (codes.some((code) => INTERRUPTED_CODES.has(code))) return 'interrupted';
  if (codes.some((code) => CONNECT_CODES.has(code))) return 'connect';
  return 'unknown';
}

const DEFAULT_PROBE_MS = 3000;

export function probeEndpoint(endpoint: string, timeoutMs = DEFAULT_PROBE_MS): Promise<'reachable' | 'local-unreachable'> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return Promise.resolve('local-unreachable');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.resolve('local-unreachable');
  const port = url.port !== '' ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve('local-unreachable');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: 'reachable' | 'local-unreachable'): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const socket: Socket = url.protocol === 'https:'
      ? tlsConnect({ host: url.hostname, port, servername: url.hostname })
      : connect({ host: url.hostname, port });
    const timer = setTimeout(() => finish('local-unreachable'), timeoutMs);
    socket.once('connect', () => {
      if (url.protocol === 'http:') finish('reachable');
    });
    socket.once('secureConnect', () => finish('reachable'));
    socket.once('error', () => finish('local-unreachable'));
  });
}
