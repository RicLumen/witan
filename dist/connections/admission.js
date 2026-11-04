export function checkConnectionAdmissible(resolved, metadata) {
    if (resolved.auth.state === 'no-auth')
        return { admissible: true };
    if (resolved.auth.state !== 'configured') {
        return { admissible: false, reason: `auth state ${resolved.auth.state}` };
    }
    const meta = metadata(resolved.auth.credentialRef);
    if (meta === undefined)
        return { admissible: false, reason: 'credential missing' };
    if (meta.state === 'ready' || meta.state === 'refreshing')
        return { admissible: true };
    const state = `credential state ${meta.state}`;
    return {
        admissible: false,
        reason: meta.reauthReason ? `${state} (${meta.reauthReason})` : state,
    };
}
/** Resume must re-resolve and compare; it must never silently switch endpoints. */
export function checkFrozenBinding(frozen, current) {
    const mismatches = [];
    if (frozen.endpoint !== current.endpoint)
        mismatches.push('endpoint');
    if (frozen.wireProtocol !== current.wireProtocol)
        mismatches.push('wire_protocol');
    if (frozen.routeProfile !== current.routeProfile)
        mismatches.push('route_profile');
    if (current.auth.state === 'no-auth') {
        // An unchanged no-auth connection is admissible: there is no
        // credential to compare, only the endpoint/profile identity.
        if (frozen.scheme !== 'none')
            mismatches.push('scheme');
        if (frozen.credentialId !== '')
            mismatches.push('credential');
        if (mismatches.length > 0)
            return { ok: false, reason: `frozen binding changed: ${mismatches.join(', ')}` };
        return { ok: true };
    }
    if (current.auth.state !== 'configured') {
        return { ok: false, reason: 'connection no longer has a configured credential' };
    }
    if (frozen.scheme !== current.auth.scheme)
        mismatches.push('scheme');
    if (frozen.credentialId !== current.auth.credentialRef.id)
        mismatches.push('credential');
    if (mismatches.length > 0)
        return { ok: false, reason: `frozen binding changed: ${mismatches.join(', ')}` };
    return { ok: true };
}
