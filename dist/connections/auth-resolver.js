import { getProfile } from '../gateway/profiles.js';
export function resolveConnection(name, conn, authDeclarations, opts) {
    const base = { name, endpoint: conn.endpoint, wireProtocol: conn.wire_protocol, routeProfile: conn.route_profile };
    let profile;
    try {
        profile = getProfile(conn.route_profile);
    }
    catch {
        return { ...base, auth: { state: 'invalid', reason: 'invalid-declaration' } };
    }
    if (profile.wireProtocol !== conn.wire_protocol) {
        return { ...base, auth: { state: 'invalid', reason: 'invalid-declaration' } };
    }
    if (conn.auth_ref === undefined) {
        return { ...base, auth: { state: 'unknown' } };
    }
    const decl = authDeclarations?.[conn.auth_ref];
    if (decl === undefined) {
        return { ...base, auth: { state: 'invalid', reason: 'missing-ref' } };
    }
    if (decl.mode === 'unknown') {
        return { ...base, auth: { state: 'unknown' } };
    }
    if (decl.mode === 'none') {
        return { ...base, auth: { state: 'no-auth' } };
    }
    const scheme = decl.scheme;
    if (!profile.authSchemes.includes(scheme)) {
        return { ...base, auth: { state: 'invalid', reason: 'unsupported-method' } };
    }
    if (decl.credential_ref === undefined) {
        return { ...base, auth: { state: 'invalid', reason: 'invalid-declaration' } };
    }
    if (!opts.credentialExists(decl.credential_ref)) {
        return { ...base, auth: { state: 'invalid', reason: 'missing-ref' } };
    }
    return { ...base, auth: { state: 'configured', scheme, credentialRef: decl.credential_ref } };
}
export function resolveAllConnections(connections, authDeclarations, opts) {
    if (connections === undefined)
        return [];
    return Object.entries(connections).map(([name, conn]) => resolveConnection(name, conn, authDeclarations, opts));
}
