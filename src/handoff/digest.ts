/**
 * Canonical JSON + snapshot digest.
 *
 * Canonical form: object keys sorted recursively (UTF-16 code-unit
 * order), arrays in order, scalars encoded exactly as JSON.stringify
 * encodes them, object properties with undefined values omitted (JSON
 * semantics), undefined array elements become null. The digest is
 * sha256 over the UTF-8 bytes of that string. The same canonical form
 * is used for payload equality in idempotency checks, so "same
 * payload" has exactly one meaning in this module.
 */
import { createHash } from 'node:crypto';
import type { DecisionSnapshot } from './types.js';

export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => (v === undefined ? 'null' : canonicalStringify(v))).join(',') + ']';
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalStringify(obj[k])).join(',') + '}';
  }
  // undefined / functions / symbols have no canonical form.
  throw new Error(`canonicalStringify: unsupported value of type ${typeof value}`);
}

export function snapshotDigest(snapshot: DecisionSnapshot): string {
  return createHash('sha256').update(canonicalStringify(snapshot), 'utf-8').digest('hex');
}

/** Canonical deep equality over submitted payloads (key order irrelevant, array order significant). */
export function canonicalEqual(a: unknown, b: unknown): boolean {
  return canonicalStringify(a) === canonicalStringify(b);
}
