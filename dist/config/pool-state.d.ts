/**
 * Pool-identity labels the loader will accept (UAA-L08).
 *
 * `verified` is not a loadable state. Evidence binding — source,
 * connection and route version, one-shot versus sticky route, and
 * revoke rules — has not landed. A machine-readable `verified` would
 * be read as attribution already checked. This module does not invent
 * that binding; it only refuses the word, and reads a historical
 * stored `verified` back as `declared` (the only meaning that token
 * ever had: a config statement, not evidence).
 */
import type { PoolObservation, QuotaPoolState } from './types.js';
export declare function poolStateRejection(value: unknown): string;
/** A pool_state token an old quota.json / checkpoint / jobs.json may contain. */
export declare function isReadableStoredPoolState(value: unknown): boolean;
/**
 * Map a stored token onto the loadable union. Legacy `verified` becomes
 * `declared`. Any other unexpected token is dropped (returned undefined)
 * so it cannot be re-emitted.
 */
export declare function coerceStoredPoolState(value: unknown): QuotaPoolState | undefined;
export declare function coercePoolObservation(obs: PoolObservation): PoolObservation;
export declare function coerceQuotaPools(pools: Record<string, PoolObservation>): Record<string, PoolObservation>;
/**
 * Human label for a pool state. Only the loadable values have their own
 * words. Anything else, including a legacy `verified` string, is 「池未知」
 * and is never rendered as 「已证实」.
 */
export declare function poolStateDisplayLabel(state: string | undefined): string | undefined;
