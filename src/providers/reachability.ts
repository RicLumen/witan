/**
 * Distinguish "nothing accepted the socket" from an upstream HTTP error.
 *
 * DNS failure, connection refused, and a timeout before any HTTP status
 * are local-unreachable. They are not `upstream_error`: the peer never
 * returned a response to classify.
 */
import { connect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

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
