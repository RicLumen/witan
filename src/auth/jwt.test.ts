import { createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyRs256IdToken } from './jwt.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
jwk.kid = 'k1';
jwk.alg = 'RS256';

function sign(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', kid: 'k1' }): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createSign('RSA-SHA256').update(`${h}.${b}`).sign(privateKey).toString('base64url');
  return `${h}.${b}.${sig}`;
}

const now = Date.parse('2026-11-02T00:00:00.000Z');
const payload = {
  iss: 'https://auth.openai.com',
  aud: 'oaiapp_test',
  exp: Math.floor(now / 1000) + 3600,
  nonce: 'n-1',
  sub: 'user-1',
  email: 'a@example.com',
};

describe('siwc id token', () => {
  it('accepts a signed token with the issued audience and nonce', () => {
    expect(verifyRs256IdToken(sign(payload), [jwk], {
      issuer: 'https://auth.openai.com',
      audience: 'oaiapp_test',
      nonce: 'n-1',
      nowMs: now,
    })).toEqual({ sub: 'user-1', email: 'a@example.com' });
  });

  it('rejects a bad signature, the wrong audience, a stale nonce, and alg none', () => {
    const token = sign(payload);
    const flipped = token.slice(0, -2) + (token.endsWith('a') ? 'b' : 'a');
    expect(() => verifyRs256IdToken(flipped, [jwk], {
      issuer: 'https://auth.openai.com', audience: 'oaiapp_test', nonce: 'n-1', nowMs: now,
    })).toThrow(/signature/);
    expect(() => verifyRs256IdToken(sign({ ...payload, aud: 'other' }), [jwk], {
      issuer: 'https://auth.openai.com', audience: 'oaiapp_test', nonce: 'n-1', nowMs: now,
    })).toThrow(/audience/);
    expect(() => verifyRs256IdToken(sign({ ...payload, nonce: 'other' }), [jwk], {
      issuer: 'https://auth.openai.com', audience: 'oaiapp_test', nonce: 'n-1', nowMs: now,
    })).toThrow(/nonce/);
    expect(() => verifyRs256IdToken(sign(payload, { alg: 'none', kid: 'k1' }), [jwk], {
      issuer: 'https://auth.openai.com', audience: 'oaiapp_test', nonce: 'n-1', nowMs: now,
    })).toThrow(/RS256/);
  });
});
