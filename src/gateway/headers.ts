/**
 * Bidirectional header filtering (S3 consult verdict, Q6).
 *
 * The forwarder strips everything that could carry caller identity or
 * hop-by-hop state, then the lease injects exactly the connection's
 * scheme headers — injection always wins because it runs after
 * filtering. Response filtering mirrors the request direction.
 */
export const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

/** Header names declared by a Connection header value (RFC 9110 §7.6.1). */
export function connectionTokens(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(',') : value ?? '';
  return raw.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
}

export type HeaderMap = Record<string, string | string[] | undefined>;

function normalize(headers: HeaderMap): HeaderMap {
  const out: HeaderMap = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key.toLowerCase()] = value;
  }
  return out;
}

/** Request direction: drop hop-by-hop, caller identity and profile identity headers. */
export function filterRequestHeaders(incoming: HeaderMap, strip: readonly string[] = []): HeaderMap {
  const headers = normalize(incoming);
  const stripSet = new Set(strip.map((h) => h.toLowerCase()));
  const out: HeaderMap = {};
  for (const [key, value] of Object.entries(headers)) {
    if (HOP_HEADERS.has(key)) continue;
    if (key === 'host' || key === 'proxy-authorization') continue;
    if (key === 'authorization' || key === 'x-api-key' || key === 'cookie') continue;
    if (stripSet.has(key)) continue;
    out[key] = value;
  }
  for (const token of connectionTokens(incoming.connection)) delete out[token];
  return out;
}

/** Response direction: drop hop-by-hop, secret-adjacent and profile identity headers. */
export function filterResponseHeaders(incoming: HeaderMap, strip: readonly string[] = []): HeaderMap {
  const headers = normalize(incoming);
  const stripSet = new Set(strip.map((h) => h.toLowerCase()));
  const out: HeaderMap = {};
  for (const [key, value] of Object.entries(headers)) {
    if (HOP_HEADERS.has(key)) continue;
    if (key === 'set-cookie' || key === 'authorization' || key === 'x-api-key' || key === 'proxy-authenticate') continue;
    if (stripSet.has(key)) continue;
    out[key] = value;
  }
  for (const token of connectionTokens(incoming.connection)) delete out[token];
  return out;
}
