/** Include wrapper and underlying codes, without looping on cyclic causes. */
export declare function errorCauseCodes(error: unknown): string[];
export declare function classifyTransportFailure(error: unknown): 'connect' | 'interrupted' | 'aborted' | 'unknown';
export declare function probeEndpoint(endpoint: string, timeoutMs?: number): Promise<'reachable' | 'local-unreachable'>;
