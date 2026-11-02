/**
 * ID-token checks for Sign in with ChatGPT.
 *
 * Signature against a caller-supplied JWKS (production fetches
 * https://auth.openai.com/.well-known/jwks.json). Issuer, audience
 * (the issued client id), expiry, and nonce are required. A key URL
 * inside the token is never fetched.
 */
import { createPublicKey, createVerify } from 'node:crypto';
import { AuthError } from './errors.js';

export interface IdTokenClaims {
  sub: string;
  email?: string;
}

export interface IdTokenExpectations {
  issuer: string;
  audience: string;
  nonce: string;
  nowMs: number;
}

const SKEW_MS = 60_000;

function b64url(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

function fail(msg: string): never {
  throw new AuthError('AUTH_CONFIG_INVALID', msg);
}

/** Verify one compact RS256 JWT. `keys` are public JWK objects. */
export function verifyRs256IdToken(token: string, keys: readonly Record<string, unknown>[], expected: IdTokenExpectations): IdTokenClaims {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p === '')) fail('id token is not a compact JWT');
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(b64url(parts[0]).toString('utf8')) as Record<string, unknown>;
    payload = JSON.parse(b64url(parts[1]).toString('utf8')) as Record<string, unknown>;
  } catch {
    fail('id token is not valid JSON');
  }
  if (header.alg !== 'RS256') fail('id token alg is not RS256');
  const kid = typeof header.kid === 'string' ? header.kid : undefined;
  const candidates = keys.filter((k) => k.kty === 'RSA' && (kid === undefined || k.kid === kid));
  if (candidates.length === 0) fail('id token signing key was not found');
  const signed = `${parts[0]}.${parts[1]}`;
  const signature = b64url(parts[2]);
  const verified = candidates.some((jwk) => {
    try {
      const key = createPublicKey({ key: jwk as never, format: 'jwk' });
      return createVerify('RSA-SHA256').update(signed).verify(key, signature);
    } catch {
      return false;
    }
  });
  if (!verified) fail('id token signature rejected');
  if (payload.iss !== expected.issuer) fail('id token issuer rejected');
  const aud = payload.aud;
  const audOk = aud === expected.audience || (Array.isArray(aud) && aud.includes(expected.audience));
  if (!audOk) fail('id token audience rejected');
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) fail('id token expiry rejected');
  if (payload.exp * 1000 + SKEW_MS <= expected.nowMs) fail('id token expiry rejected');
  if (payload.nonce !== expected.nonce) fail('id token nonce rejected');
  if (typeof payload.sub !== 'string' || !payload.sub) fail('id token subject rejected');
  const claims: IdTokenClaims = { sub: payload.sub };
  if (typeof payload.email === 'string' && payload.email) claims.email = payload.email;
  return claims;
}
