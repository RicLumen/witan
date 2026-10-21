import type { DecisionSnapshot } from './types.js';
export declare function canonicalStringify(value: unknown): string;
export declare function snapshotDigest(snapshot: DecisionSnapshot): string;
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
