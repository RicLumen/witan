export function managerToInjector(manager, ref, scheme) {
    return {
        acquire: (signal) => manager.getLease(ref, scheme, { signal }),
        afterUnauthorized: (rejected, signal) => manager.afterUnauthorized(ref, rejected.credentialVersion, scheme, { signal }),
    };
}
