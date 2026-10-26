import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addApiKey, importCredential, listCredentials, logoutCredential, statusCredential } from './commands.js';
import { CredentialStore } from './credential-store.js';

const tmpRoot = () => mkdtempSync(join(tmpdir(), 'witan-auth-cmd-'));

describe('auth commands', () => {
  it('imports codex auth json without ever exposing secrets in results', () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const file = join(dir, 'auth.json');
      writeFileSync(file, JSON.stringify({
        tokens: { id_token: 'id-secret', access_token: 'at-secret', refresh_token: 'rt-secret', account_id: 'acc-1' },
        last_refresh: '2026-10-26T20:00:00.000Z',
      }));
      const { ref, record, note } = importCredential(store, 'codex-auth-json', file);
      expect(record.providerProfile).toBe('codex');
      expect(record.value).toMatchObject({ kind: 'oauth', accessToken: 'at-secret', refreshToken: 'rt-secret', accountId: 'acc-1' });
      expect(record.state).toBe('ready');
      expect(note).toContain('Shared-session prerequisite');
      const meta = statusCredential(store, ref.id);
      expect(JSON.stringify(meta)).not.toContain('secret');
      expect(meta.hasRefreshToken).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed imports and warns for live CLI dirs', () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const bad = join(dir, 'bad.json');
      writeFileSync(bad, JSON.stringify({ tokens: {} }));
      expect(() => importCredential(store, 'codex-auth-json', bad)).toThrow(/no access_token/);
      expect(() => importCredential(store, 'codex-auth-json', join(dir, 'missing.json'))).toThrow(/cannot read/);
      const witan = join(dir, 'witan.json');
      writeFileSync(witan, JSON.stringify({
        providerProfile: 'codex',
        value: { kind: 'oauth', accessToken: 'at', refreshToken: 'rt' },
      }));
      const imported = importCredential(store, 'witan-oauth-v1', witan);
      expect(imported.record.providerProfile).toBe('codex');
      const smuggled = join(dir, 'smuggled.json');
      writeFileSync(smuggled, JSON.stringify({
        providerProfile: 'codex',
        value: { kind: 'oauth', accessToken: 'at', injected: 'x' },
      }));
      expect(() => importCredential(store, 'witan-oauth-v1', smuggled)).toThrow(/unknown oauth field/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds api keys, lists, and tombstones on logout', async () => {
    const dir = tmpRoot();
    try {
      const store = new CredentialStore(dir);
      const { ref } = addApiKey(store, 'deepseek', '  key-123  ');
      expect(store.load(ref)?.value).toMatchObject({ kind: 'api-key', apiKey: 'key-123' });
      const listed = listCredentials(store);
      expect(listed.credentials).toHaveLength(1);
      expect(listed.broken).toEqual([]);
      const meta = await logoutCredential(store, ref.id);
      expect(meta.state).toBe('signed-out');
      expect(store.load(ref)?.value).toBeNull();
      expect(store.load(ref)?.credentialVersion).not.toBe(listed.credentials[0].credentialVersion);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
