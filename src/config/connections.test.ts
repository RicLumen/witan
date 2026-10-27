import { describe, expect, it } from 'vitest';
import { validateConfig } from './loader.js';
import type { WitanConfig } from './types.js';

const base = (): WitanConfig => ({
  version: 1,
  participants: { alice: { transport: 'mock' } },
  roles: { deliberators: ['alice'], decider: 'alice', summarizer: 'alice', verifier: 'alice' },
});

describe('connections + auth config validation', () => {
  it('accepts valid connections and auth declarations', () => {
    const cfg = base();
    cfg.connections = {
      gw: { endpoint: 'http://127.0.0.1:3425', wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
    };
    cfg.auth = {
      'gw-auth': { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: 'cred-1' } },
      open: { mode: 'none' },
    };
    expect(() => validateConfig(cfg)).not.toThrow();
  });

  it('accepts the gateway transport (round-2 fix: loader whitelist)', () => {
    const cfg = base();
    cfg.participants = { g: { transport: 'gateway', connection: 'gw', model: 'm' } };
    cfg.roles = { deliberators: ['g'], decider: 'g', summarizer: 'g', verifier: 'g' };
    cfg.connections = {
      gw: { endpoint: 'http://127.0.0.1:3425', wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
    };
    cfg.auth = { 'gw-auth': { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: 'cred-1' } } };
    expect(() => validateConfig(cfg)).not.toThrow();
  });

  it('rejects path-ful endpoints, bad modes and unsafe ref ids', () => {
    const badEndpoint = base();
    badEndpoint.connections = { gw: { endpoint: 'http://127.0.0.1:3425/v1', wire_protocol: 'chat', route_profile: 'openai-chat-v1' } };
    expect(() => validateConfig(badEndpoint)).toThrow(/without a path/);
    const badMode = base();
    badMode.auth = { x: { mode: 'bogus' as 'none' } };
    expect(() => validateConfig(badMode)).toThrow(/mode must be/);
    const unknownMode = base();
    unknownMode.auth = { x: { mode: 'unknown' } };
    expect(() => validateConfig(unknownMode)).not.toThrow();
    const unknownWithScheme = base();
    unknownWithScheme.auth = { x: { mode: 'unknown', scheme: 'bearer' } };
    expect(() => validateConfig(unknownWithScheme)).toThrow(/carries no scheme/);
    const noneWithScheme = base();
    noneWithScheme.auth = { x: { mode: 'none', scheme: 'bearer' } };
    expect(() => validateConfig(noneWithScheme)).toThrow(/carries no scheme/);
    const badRef = base();
    badRef.auth = { x: { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: '../escape' } } };
    expect(() => validateConfig(badRef)).toThrow(/unsafe shape/);
    const wrongStore = base();
    // Runtime-invalid store value (the type narrows it to 'witan'; the
    // loader must still reject it for YAML-loaded configs).
    wrongStore.auth = { x: { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'magpie' as 'witan', id: 'cred-1' } } };
    expect(() => validateConfig(wrongStore)).toThrow(/must be 'witan'/);
  });
});
