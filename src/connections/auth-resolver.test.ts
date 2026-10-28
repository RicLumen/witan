import { describe, expect, it } from 'vitest';
import { resolveConnection } from './auth-resolver.js';
import type { AuthDeclaration, ConnectionConfig } from '../config/types.js';

const conn = (over: Partial<ConnectionConfig> = {}): ConnectionConfig => ({
  endpoint: 'http://127.0.0.1:3425',
  wire_protocol: 'chat',
  route_profile: 'openai-chat-v1',
  ...over,
});

const exists = (ids: string[]) => (ref: { id: string }) => ids.includes(ref.id);

describe('auth resolver four states', () => {
  it('resolves configured, no-auth, unknown and invalid distinctly', () => {
    const decls: Record<string, AuthDeclaration> = {
      'magpie-auth': { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: 'cred-1' } },
      open: { mode: 'none' },
    };
    expect(resolveConnection('a', conn({ auth_ref: 'magpie-auth' }), decls, { credentialExists: exists(['cred-1']) }).auth)
      .toEqual({ state: 'configured', scheme: 'bearer', credentialRef: { store: 'witan', id: 'cred-1' } });
    expect(resolveConnection('b', conn({ auth_ref: 'open' }), decls, { credentialExists: exists([]) }).auth)
      .toEqual({ state: 'no-auth' });
    expect(resolveConnection('c', conn(), decls, { credentialExists: exists([]) }).auth)
      .toEqual({ state: 'unknown' });
    expect(resolveConnection('d', conn({ auth_ref: 'missing' }), decls, { credentialExists: exists([]) }).auth)
      .toEqual({ state: 'invalid', reason: 'missing-ref' });
    expect(resolveConnection('e', conn({ auth_ref: 'magpie-auth' }), decls, { credentialExists: exists([]) }).auth)
      .toEqual({ state: 'invalid', reason: 'missing-ref' });
  });

  it('maps an explicit unknown declaration to state unknown', () => {
    const resolved = resolveConnection('gw', conn({ auth_ref: 'gw-auth' }), { 'gw-auth': { mode: 'unknown' } }, { credentialExists: () => true });
    expect(resolved.auth).toEqual({ state: 'unknown' });
  });

  it('rejects unknown profiles, wire mismatches and unsupported schemes', () => {
    const decls: Record<string, AuthDeclaration> = {
      key: { mode: 'credential', scheme: 'x-api-key', credential_ref: { store: 'witan', id: 'cred-1' } },
    };
    expect(resolveConnection('a', conn({ route_profile: 'no-such-profile' }), decls, { credentialExists: exists(['cred-1']) }).auth)
      .toEqual({ state: 'invalid', reason: 'invalid-declaration' });
    expect(resolveConnection('b', conn({ wire_protocol: 'responses' }), decls, { credentialExists: exists(['cred-1']) }).auth)
      .toEqual({ state: 'invalid', reason: 'invalid-declaration' });
    // openai-chat-v1 supports bearer only; x-api-key is unsupported there.
    expect(resolveConnection('c', conn({ auth_ref: 'key' }), decls, { credentialExists: exists(['cred-1']) }).auth)
      .toEqual({ state: 'invalid', reason: 'unsupported-method' });
  });

  it('magpie credential refs never leak upstream tokens: only the ref is carried', () => {
    const decls: Record<string, AuthDeclaration> = {
      'magpie-auth': { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: 'cred-1' } },
    };
    const resolved = resolveConnection('gw', conn({ auth_ref: 'magpie-auth' }), decls, { credentialExists: exists(['cred-1']) });
    expect(JSON.stringify(resolved)).not.toContain('token');
    expect(resolved.auth).toMatchObject({ state: 'configured' });
  });
});
