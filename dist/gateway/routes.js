function fail(msg) {
    throw new Error(`invalid route table: ${msg}`);
}
/** Strict path-shape validation: absolute path, no traversal, no ambiguous encoding. */
export function splitPath(rawPath) {
    if (!rawPath.startsWith('/'))
        return null;
    if (rawPath.startsWith('//'))
        return null;
    if (rawPath.includes('://'))
        return null;
    const q = rawPath.indexOf('?');
    const path = q >= 0 ? rawPath.slice(0, q) : rawPath;
    const query = q >= 0 ? rawPath.slice(q + 1) : '';
    if (path.includes('\\'))
        return null;
    if (path.split('/').includes('..'))
        return null;
    if (/%2f|%5c|%00/i.test(path))
        return null;
    try {
        const decoded = decodeURIComponent(path);
        if (decoded.includes('\0'))
            return null;
    }
    catch {
        return null;
    }
    return { path, query };
}
function rebuildQuery(query, allowed) {
    if (query === '')
        return '';
    if (allowed === null)
        return query;
    const params = new URLSearchParams(query);
    const kept = new URLSearchParams();
    for (const key of params.keys()) {
        if (!allowed.includes(key))
            return null;
    }
    for (const [key, value] of params)
        kept.append(key, value);
    return kept.toString();
}
export function compileRoutes(targetBaseUrl, profile) {
    let target;
    try {
        target = new URL(targetBaseUrl);
    }
    catch {
        fail(`target base URL is not a URL: ${targetBaseUrl}`);
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:')
        fail('target must be http or https');
    if (target.pathname !== '/' && target.pathname !== '')
        fail('target base URL must be origin-only (no path)');
    const seen = new Set();
    const seenIds = new Set();
    for (const route of profile.routes) {
        if (seenIds.has(route.id))
            fail(`duplicate route id: ${route.id}`);
        seenIds.add(route.id);
        if (route.wireProtocol !== profile.wireProtocol)
            fail(`route ${route.id} wire protocol differs from profile`);
        for (const side of [route.incoming, route.upstream]) {
            if (!side.method || !side.path.startsWith('/'))
                fail(`route ${route.id} has a non-absolute ${side.method} ${side.path}`);
            if (side.path.split('/').includes('..'))
                fail(`route ${route.id} path traverses: ${side.path}`);
        }
        const key = `${route.incoming.method.toUpperCase()} ${route.incoming.path}`;
        if (seen.has(key))
            fail(`duplicate incoming route: ${key}`);
        seen.add(key);
    }
    const origin = `${target.protocol}//${target.host}`;
    return {
        targetOrigin: origin,
        profileId: profile.id,
        isPathValid(rawPath) {
            return splitPath(rawPath) !== null;
        },
        match(method, rawPath) {
            const split = splitPath(rawPath);
            if (split === null)
                return null;
            const m = (method ?? '').toUpperCase();
            for (const route of profile.routes) {
                if (route.incoming.method.toUpperCase() !== m)
                    continue;
                if (route.incoming.path !== split.path)
                    continue;
                const query = rebuildQuery(split.query, route.queryKeys);
                if (query === null)
                    return null;
                return { route, upstreamPath: query === '' ? route.upstream.path : `${route.upstream.path}?${query}` };
            }
            return null;
        },
    };
}
