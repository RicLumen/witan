import { describe, expect, it } from 'vitest';
import { checkConnectionAdmissible, checkFrozenBinding, type FrozenConnectionBinding } from './admission.js';
import type { ResolvedConnection } from './auth-resolver.js';
import type { CredentialState } from '../auth/types.js';

const configured = (over: Partial<ResolvedConnection> = {}): ResolvedConnection => ({
  name: 'gw',
  endpoint: 'http://127.0.0.1:3425',
  wireProtocol: 'chat',
  routeProfile: 'openai-chat-v1',
  auth: { state: 'configured', scheme: 'bearer', credentialRef: { store: 'witan', id: 'cred-1' } },
  ...over,
});

const frozen: FrozenConnectionBinding = {
  name: 'gw',
  endpoint: 'http://127.0.0.1:3425',
  wireProtocol: 'chat',
  routeProfile: 'openai-chat-v1',
  scheme: 'bearer',
  credentialId: 'cred-1',
};

describe('connection admission', () => {
  it('admits ready and refreshing, refuses signed-out and missing', () => {
    const meta = (state: CredentialState) => () => ({ id: 'cred-1', providerProfile: 'x', state, credentialVersion: 'v1', revision: 1, hasRefreshToken: true });
    expect(checkConnectionAdmissible(configured(), meta('ready'))).toEqual({ admissible: true });
    expect(checkConnectionAdmissible(configured(), meta('refreshing'))).toEqual({ admissible: true });
    expect(checkConnectionAdmissible(configured(), meta('signed-out'))).toMatchObject({ admissible: false });
    expect(checkConnectionAdmissible(configured(), () => undefined)).toMatchObject({ admissible: false });
    expect(checkConnectionAdmissible({ ...configured(), auth: { state: 'unknown' } }, meta('ready'))).toMatchObject({ admissible: false });
    expect(checkConnectionAdmissible({ ...configured(), auth: { state: 'no-auth' } }, () => undefined)).toEqual({ admissible: true });
  });

  it('prints a stored reauth reason next to a refused credential state', () => {
    const meta = (state: CredentialState, reauthReason?: string) => () => ({
      id: 'cred-1', providerProfile: 'x', state, credentialVersion: 'v1', revision: 1, hasRefreshToken: false, reauthReason,
    });
    expect(checkConnectionAdmissible(configured(), meta('reauth-required', 'refresh_outcome_unknown'))).toEqual({
      admissible: false,
      reason: 'credential state reauth-required (refresh_outcome_unknown)',
    });
    expect(checkConnectionAdmissible(configured(), meta('reauth-required', 'refresh_token_rejected'))).toEqual({
      admissible: false,
      reason: 'credential state reauth-required (refresh_token_rejected)',
    });
    expect(checkConnectionAdmissible(configured(), meta('signed-out'))).toEqual({
      admissible: false,
      reason: 'credential state signed-out',
    });
  });

  it('frozen binding blocks silent endpoint, profile, scheme and credential switches', () => {
    expect(checkFrozenBinding(frozen, configured())).toEqual({ ok: true });
    expect(checkFrozenBinding(frozen, { ...configured(), endpoint: 'http://127.0.0.1:9999' })).toMatchObject({ ok: false, reason: expect.stringContaining('endpoint') });
    expect(checkFrozenBinding(frozen, { ...configured(), routeProfile: 'codex-responses-v1' })).toMatchObject({ ok: false });
    expect(checkFrozenBinding(frozen, { ...configured(), auth: { state: 'configured', scheme: 'x-api-key', credentialRef: { store: 'witan', id: 'cred-1' } } })).toMatchObject({ ok: false, reason: expect.stringContaining('scheme') });
    expect(checkFrozenBinding(frozen, { ...configured(), auth: { state: 'unknown' } })).toMatchObject({ ok: false });
  });

  it('admits an unchanged no-auth frozen binding and rejects its changes', () => {
    const noAuthFrozen: FrozenConnectionBinding = {
      name: 'open', endpoint: 'http://127.0.0.1:11434', wireProtocol: 'chat',
      routeProfile: 'openai-chat-v1', scheme: 'none', credentialId: '',
    };
    const noAuth: ResolvedConnection = {
      name: 'open', endpoint: noAuthFrozen.endpoint, wireProtocol: noAuthFrozen.wireProtocol,
      routeProfile: noAuthFrozen.routeProfile, auth: { state: 'no-auth' },
    };
    expect(checkFrozenBinding(noAuthFrozen, noAuth)).toEqual({ ok: true });
    expect(checkFrozenBinding(noAuthFrozen, { ...noAuth, endpoint: 'http://127.0.0.1:9999' })).toMatchObject({ ok: false });
    expect(checkFrozenBinding(noAuthFrozen, { ...noAuth, auth: { state: 'configured', scheme: 'bearer', credentialRef: { store: 'witan', id: 'cred-1' } } })).toMatchObject({ ok: false });
    expect(checkConnectionAdmissible(noAuth, () => undefined)).toEqual({ admissible: true });
  });
});
