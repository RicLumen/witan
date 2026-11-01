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
import type { ConnectionConfig, ParticipantConfig, PoolObservation, QuotaPoolState, SubscriptionQuota } from './types.js';
export declare function poolStateRejection(value: unknown, field?: string): string;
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
/** Pool fields a connection may declare. rpm/rpd are not among them. */
export declare const QUOTA_POOL_FIELDS: readonly ["billing_type", "pool_state", "window", "reset_at", "remaining", "remaining_unit", "remaining_source", "remaining_observed_at", "max_concurrency"];
/**
 * Fields that must agree when both the participant and its connection
 * declare them. Observations (remaining*) are excluded, same as quota_group.
 */
export declare const QUOTA_POOL_AGREEMENT_FIELDS: readonly ["billing_type", "pool_state", "window", "reset_at", "max_concurrency"];
/**
 * One quota for scheduling and freeze. rpm/rpd stay on the participant.
 * Pool fields come from the connection when it declares them.
 * No connection, or a connection with no quota_pool, leaves the
 * participant quota unchanged.
 */
export declare function effectiveQuota(participant: ParticipantConfig | undefined, connection: ConnectionConfig | undefined): SubscriptionQuota | undefined;
export declare function poolStateDisplayLabel(state: string | undefined): string | undefined;
