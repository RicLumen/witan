/**
 * Bidirectional header filtering (S3 consult verdict, Q6).
 *
 * The forwarder strips everything that could carry caller identity or
 * hop-by-hop state, then the lease injects exactly the connection's
 * scheme headers — injection always wins because it runs after
 * filtering. Response filtering mirrors the request direction.
 */
export declare const HOP_HEADERS: Set<string>;
/** Header names declared by a Connection header value (RFC 9110 §7.6.1). */
export declare function connectionTokens(value: string | string[] | undefined): string[];
export type HeaderMap = Record<string, string | string[] | undefined>;
/** Request direction: drop hop-by-hop, caller identity and profile identity headers. */
export declare function filterRequestHeaders(incoming: HeaderMap, strip?: readonly string[]): HeaderMap;
/** Response direction: drop hop-by-hop, secret-adjacent and profile identity headers. */
export declare function filterResponseHeaders(incoming: HeaderMap, strip?: readonly string[]): HeaderMap;
