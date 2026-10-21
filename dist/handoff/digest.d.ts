import type { DecisionSnapshot } from './types.js';
export declare function canonicalStringify(value: unknown): string;
export declare function snapshotDigest(snapshot: DecisionSnapshot): string;
/** Canonical deep equality over submitted payloads (key order irrelevant, array order significant). */
export declare function canonicalEqual(a: unknown, b: unknown): boolean;
