import { describe, expect, it } from 'vitest';
import { TokenManager } from '../auth/token-manager.js';
import type { CredentialRecord, CredentialRef, CredentialStorePort, CredentialTransaction } from '../auth/types.js';
import { managerToInjector } from './token-injector.js';

/** Minimal port: one oauth record with an account id, no refresh. */
class SingleStore implements CredentialStorePort {
  constructor(private readonly record: CredentialRecord) {}
  load(ref: CredentialRef): CredentialRecord | undefined {
    return ref.id === this.record.credentialVersion ? JSON.parse(JSON.stringify(this.record)) as CredentialRecord : undefined;
  }
  async withExclusive<T>(ref: CredentialRef, op: (tx: CredentialTransaction) => Promise<T>): Promise<T> {
    const current = this.load(ref);
    if (!current) throw new Error('not found');
    const tx: CredentialTransaction = { record: current, commit: async () => {} };
    return op(tx);
  }
  syncCredentialsDir(): void {}
}

describe('gateway token injector', () => {
  it('injects the credential account id into declared identity headers', async () => {
    const record: CredentialRecord = {
      schemaVersion: 1,
      revision: 1,
      credentialVersion: 'v1',
      providerProfile: 'codex',
      state: 'ready',
      value: {
        kind: 'oauth', accessToken: 'at', refreshToken: 'rt',
        accountId: 'acc-credential', expiresAt: '2027-01-01T00:00:00.000Z',
      },
    };
    const mgr = new TokenManager(new SingleStore(record), { now: () => Date.parse('2026-10-27T09:00:00.000Z') });
    const injector = managerToInjector(mgr, { store: 'witan', id: 'v1' }, 'bearer', ['chatgpt-account-id']);
    const lease = await injector.acquire(new AbortController().signal);
    const headers: Record<string, string> = { 'chatgpt-account-id': 'acc-caller' };
    lease.apply(headers);
    expect(headers.authorization).toBe('Bearer at');
    expect(headers['chatgpt-account-id']).toBe('acc-credential');
    expect(lease.accountId).toBe('acc-credential');
  });
});
