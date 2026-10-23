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
import type { DecisionSnapshot, HumanAssignmentInput } from './types.js';
import { ASSIGNMENT_DIGEST_VERSION } from './types.js';

export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const v = value[i];
      parts.push(v === undefined ? 'null' : canonicalStringify(v));
    }
    return '[' + parts.join(',') + ']';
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

/**
 * HIL content digest (docs/protocols/hil-handoff.md). Covers ONLY the
 * delivered content: the action's source object and the assignment's
 * content fields. Identity fields (handoff_id, action_key,
 * assignment_id, created_by, at) are deliberately excluded — the same
 * content re-issued under a new id digests identically. Defaults are
 * materialized before hashing: absent lists become [], absent text
 * fields become null, so "absent" has exactly one digest meaning.
 */
export function assignmentDigest(
  input: HumanAssignmentInput,
  actionSource: Record<string, unknown>,
): string {
  const content = {
    digest_version: ASSIGNMENT_DIGEST_VERSION,
    kind: 'human_assignment',
    action_source: actionSource,
    instructions: input.instructions,
    context: input.context ?? null,
    environment: input.environment ?? null,
    expected_result: input.expected_result ?? null,
    stop_conditions: input.stop_conditions ?? [],
    confirmation_requirements: input.confirmation_requirements ?? [],
    risk_notes: input.risk_notes,
    due_at: input.due_at ?? null,
    executor_label: input.executor_label ?? null,
    supersedes: input.supersedes ?? null,
  };
  return createHash('sha256').update(canonicalStringify(content), 'utf-8').digest('hex');
}

/** Canonical deep equality over submitted payloads (key order irrelevant, array order significant). */
export function canonicalEqual(a: unknown, b: unknown): boolean {
  return canonicalStringify(a) === canonicalStringify(b);
}

/**
 * Recursively enforce plain-JSON values before storage. In-process
 * callers could otherwise smuggle in values that canonicalize
 * deceptively (a Date has no enumerable keys, so two different Dates
 * compare "identical") or share memory with the store (typed arrays
 * over a SharedArrayBuffer survive structuredClone). JSON arriving
 * over stdio always satisfies this; the check makes the store safe
 * for every caller.
 */
export function assertJsonValue(value: unknown, path = 'value'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${path}: non-finite numbers are not JSON values`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) throw new Error(`${path}[${i}]: sparse arrays are not JSON values`);
      assertJsonValue(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`${path}: only plain objects are JSON values`);
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertJsonValue(v, `${path}.${k}`);
    }
    return;
  }
  throw new Error(`${path}: values of type ${typeof value} are not JSON values`);
}
