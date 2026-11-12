import { describe, expect, it } from 'vitest';
import { classifyTransportFailure, errorCauseCodes } from './reachability.js';

describe('transport classification', () => {
  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])( 'connect: %s', (code) => {
    expect(classifyTransportFailure(new TypeError('fetch failed', { cause: { code } }))).toBe('connect');
  });
  it.each(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', 'EPROTO', 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING'])( 'interrupted: %s', (code) => {
    expect(classifyTransportFailure({ cause: { code } })).toBe('interrupted');
  });
  it('handles nested wrapper codes, cycles and abort priority', () => {
    const error = { code: 'UPSTREAM_ERROR', cause: { code: 'ECONNRESET', cause: {} } };
    error.cause.cause = error;
    expect(errorCauseCodes(error)).toEqual(['UPSTREAM_ERROR', 'ECONNRESET']);
    expect(classifyTransportFailure(error)).toBe('interrupted');
    expect(classifyTransportFailure({ name: 'AbortError', cause: error })).toBe('aborted');
    expect(classifyTransportFailure({ cause: { code: 'ABORT_ERR' } })).toBe('aborted');
  });
  it('does not infer connection phase from a TypeError or ambiguous timeout', () => {
    expect(classifyTransportFailure(new TypeError('fetch failed'))).toBe('unknown');
    expect(classifyTransportFailure({ code: 'ETIMEDOUT' })).toBe('unknown');
    expect(classifyTransportFailure(null)).toBe('unknown');
  });
});
