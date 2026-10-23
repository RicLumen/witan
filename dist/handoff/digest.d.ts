import type { DecisionSnapshot, HumanAssignmentInput } from './types.js';
export declare function canonicalStringify(value: unknown): string;
export declare function snapshotDigest(snapshot: DecisionSnapshot): string;
/**
 * HIL content digest (docs/protocols/hil-handoff.md). Covers ONLY the
 * delivered content: the action's source object and the assignment's
 * content fields. Identity fields (handoff_id, action_key,
 * assignment_id, created_by, at) are deliberately excluded — the same
 * content re-issued under a new id digests identically. Defaults are
 * materialized before hashing: absent lists become [], absent text
 * fields become null, so "absent" has exactly one digest meaning.
 */
export declare function assignmentDigest(input: HumanAssignmentInput, actionSource: Record<string, unknown>): string;
/** Canonical deep equality over submitted payloads (key order irrelevant, array order significant). */
export declare function canonicalEqual(a: unknown, b: unknown): boolean;
/**
 * Recursively enforce plain-JSON values before storage. In-process
 * callers could otherwise smuggle in values that canonicalize
 * deceptively (a Date has no enumerable keys, so two different Dates
 * compare "identical") or share memory with the store (typed arrays
 * over a SharedArrayBuffer survive structuredClone). JSON arriving
 * over stdio always satisfies this; the check makes the store safe
 * for every caller.
 */
export declare function assertJsonValue(value: unknown, path?: string): void;
