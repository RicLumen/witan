export function managerToInjector(manager, ref, scheme, identityHeaders = []) {
    const wrap = (inner) => ({
        credentialVersion: inner.credentialVersion,
        accountId: inner.accountId,
        apply: (headers) => {
            inner.apply(headers);
            if (inner.accountId !== undefined) {
                for (const name of identityHeaders)
                    headers[name] = inner.accountId;
            }
        },
    });
    return {
        acquire: async (signal) => wrap(await manager.getLease(ref, scheme, { signal })),
        afterUnauthorized: async (rejected, signal) => wrap(await manager.afterUnauthorized(ref, rejected.credentialVersion, scheme, { signal })),
    };
}
