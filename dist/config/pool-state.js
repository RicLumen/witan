export function poolStateRejection(value) {
    if (value === 'verified') {
        return "quota.pool_state 'verified' is rejected until evidence binding lands (UAA-L08: source, connection and route version, one-shot versus sticky route, and revoke rules). Use 'declared' or 'unknown'";
    }
    return `quota.pool_state must be 'declared' or 'unknown', got ${String(value)}`;
}
/** A pool_state token an old quota.json / checkpoint / jobs.json may contain. */
export function isReadableStoredPoolState(value) {
    return value === undefined || value === 'declared' || value === 'unknown' || value === 'verified';
}
/**
 * Map a stored token onto the loadable union. Legacy `verified` becomes
 * `declared`. Any other unexpected token is dropped (returned undefined)
 * so it cannot be re-emitted.
 */
export function coerceStoredPoolState(value) {
    if (value === 'verified')
        return 'declared';
    if (value === 'declared' || value === 'unknown')
        return value;
    return undefined;
}
export function coercePoolObservation(obs) {
    if (obs == null || typeof obs !== 'object')
        return obs;
    const raw = obs.pool_state;
    if (raw === undefined || raw === 'declared' || raw === 'unknown')
        return obs;
    const next = coerceStoredPoolState(raw);
    if (next === undefined) {
        const copy = { ...obs };
        delete copy.pool_state;
        return copy;
    }
    return { ...obs, pool_state: next };
}
export function coerceQuotaPools(pools) {
    let changed = false;
    const out = {};
    for (const [key, obs] of Object.entries(pools)) {
        if (obs == null || typeof obs !== 'object') {
            out[key] = obs;
            continue;
        }
        const next = coercePoolObservation(obs);
        if (next !== obs)
            changed = true;
        out[key] = next;
    }
    return changed ? out : pools;
}
/**
 * Human label for a pool state. Only the loadable values have their own
 * words. Anything else, including a legacy `verified` string, is 「池未知」
 * and is never rendered as 「已证实」.
 */
export function poolStateDisplayLabel(state) {
    if (state === undefined)
        return undefined;
    if (state === 'declared')
        return '池已声明';
    if (state === 'unknown')
        return '池未知';
    return '池未知';
}
