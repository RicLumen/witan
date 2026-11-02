/**
 * Model discovery: per-source model listing with typed results.
 *
 * A "source" is a connection profile derived from an existing participant
 * entry (transport + endpoint + credentials). Discovery NEVER makes a
 * generation call — only model-list endpoints and local catalog data.
 * Failures are isolated per source: one bad source does not affect others.
 */
import OpenAI from 'openai';
import { CredentialStore } from '../auth/credential-store.js';
import { resolveAuthDir } from '../auth/commands.js';
import type { CredentialValue } from '../auth/types.js';
import { resolveConnection } from '../connections/auth-resolver.js';
import type { ParticipantConfig, WitanConfig } from '../config/types.js';
import type { ProviderStatus } from '../providers/types.js';
import { createProvider } from '../providers/factory.js';
import { catalogModelsForTransport, lookupCatalog, type CatalogEntry } from './catalog.js';

export type DiscoveryStatus = 'ok' | 'no_auth' | 'enumeration_unavailable' | 'error';
export type FreeTier = 'yes' | 'no' | 'unknown';

export interface SourceProfile {
  id: string;
  transport: string;
  baseUrl?: string;
  /** Expanded key, used for network calls only. Never written back to disk. */
  apiKey?: string;
  /** Gateway connection origin. Discovery GETs this origin; it is not a base path. */
  endpoint?: string;
  /** Official Gemini credential shape. API keys use the key query; oauth uses Bearer. */
  credentialKind?: 'api-key' | 'oauth';
  /** Cloud project id for x-goog-user-project. Absent on API keys. */
  userProject?: string;
  /** Four-state auth for a gateway source. Absent on other transports. */
  authState?: 'no-auth' | 'configured' | 'unknown' | 'invalid';
  quotaGroup?: string;
  freeTier: FreeTier;
}

/** Existence and bearer secret for a witan credential. Must not log the secret. */
export interface GatewayCredentialReader {
  exists(id: string): boolean;
  bearer(id: string): string | undefined;
  kind?(id: string): 'api-key' | 'oauth' | undefined;
  accountId?(id: string): string | undefined;
}

export interface DiscoveredModel {
  source: string;
  model: string;
  /** True when the model came from a live enumeration; false for catalog fallback. */
  verified: boolean;
  catalog?: CatalogEntry;
}

export interface SourceDiscovery {
  source: string;
  transport: string;
  status: DiscoveryStatus;
  detail?: string;
  /** Zero-tool deliberation admission for this source's transport. */
  admitted: boolean;
  freeTier: FreeTier;
  models: DiscoveredModel[];
}

interface ListerResult {
  status: DiscoveryStatus;
  detail?: string;
  models?: string[];
}

/** Transport listers, injectable for tests. */
export interface TransportListers {
  openaiCompatible(profile: SourceProfile): Promise<ListerResult>;
  gemini(profile: SourceProfile): Promise<ListerResult>;
  cliStatus(profile: SourceProfile): Promise<ProviderStatus>;
  /** GET {origin}/v1/models. Not the host forwarder. */
  gateway(profile: SourceProfile): Promise<ListerResult>;
  /** GET https://api.openai.com/v1/models. Not a generation call. */
  openaiResponses(profile: SourceProfile): Promise<ListerResult>;
  /** GET the official Gemini models list. Not a generation call. */
  geminiGenerate(profile: SourceProfile): Promise<ListerResult>;
}

const TIMEOUT_MS = 15000;

/** Redact before truncating so a key crossing the length limit cannot leak. */
function safeDetail(detail: string | undefined, profile: SourceProfile): string | undefined {
  if (detail === undefined) return undefined;
  let redacted = detail;
  if (profile.apiKey) {
    for (const credential of [profile.apiKey, encodeURIComponent(profile.apiKey)]) {
      redacted = redacted.split(credential).join('[REDACTED]');
    }
  }
  return redacted
    .replace(/(\bBearer\s+)[^\s"'<>;,]+/gi, '$1[REDACTED]')
    .replace(/(\b(?:api[_-]?key|key|access_token|token)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,}"']+)/gi, '$1[REDACTED]')
    .slice(0, 200);
}

export const defaultListers: TransportListers = {
  async openaiCompatible(profile) {
    if (!profile.apiKey) return { status: 'no_auth', detail: 'API key not configured' };
    try {
      const client = new OpenAI({ apiKey: profile.apiKey, baseURL: profile.baseUrl, maxRetries: 0 });
      const page = await client.models.list({ signal: AbortSignal.timeout(TIMEOUT_MS) });
      const models = page.data.map((m) => m.id).filter(Boolean).sort();
      return { status: 'ok', models };
    } catch (err) {
      const status = (err as { status?: number }).status;
      const msg = safeDetail((err as Error).message ?? '', profile);
      if (status === 401) return { status: 'no_auth', detail: msg };
      if (status === 403 || status === 404 || status === 405) {
        return { status: 'enumeration_unavailable', detail: `model enumeration unavailable (HTTP ${status})` };
      }
      if (status === 429) return { status: 'error', detail: `rate limited during discovery (HTTP 429)` };
      return { status: 'error', detail: msg };
    }
  },

  async gemini(profile) {
    if (!profile.apiKey) return { status: 'no_auth', detail: 'API key not configured' };
    try {
      const models: string[] = [];
      const seenTokens = new Set<string>();
      let pageToken: string | undefined;
      let truncated = false;
      // The models list paginates; follow nextPageToken until exhausted,
      // with a repeated-token guard and a high safety cap. Hitting the cap
      // is reported, never silently presented as a complete list.
      for (let page = 0; page < 50; page++) {
        const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
        url.searchParams.set('key', profile.apiKey);
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (res.status === 400 || res.status === 403) {
          return { status: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
        }
        if (res.status === 404 || res.status === 405) {
          return { status: 'enumeration_unavailable', detail: `model enumeration unavailable (HTTP ${res.status})` };
        }
        if (res.status === 429) return { status: 'error', detail: 'rate limited during discovery (HTTP 429)' };
        if (!res.ok) return { status: 'error', detail: `models list HTTP ${res.status}` };
        const body = (await res.json()) as { models?: { name?: string }[]; nextPageToken?: string };
        for (const m of body.models ?? []) {
          const name = (m.name ?? '').replace(/^models\//, '');
          if (name) models.push(name);
        }
        const next = body.nextPageToken;
        if (!next) break;
        if (seenTokens.has(next)) { truncated = true; break; }
        seenTokens.add(next);
        pageToken = next;
        if (page === 49) truncated = true;
      }
      return {
        status: 'ok',
        models: [...new Set(models)].sort(),
        ...(truncated ? { detail: 'model list may be incomplete (pagination limit reached)' } : {}),
      };
    } catch (err) {
      return { status: 'error', detail: safeDetail((err as Error).message, profile) };
    }
  },

  async gateway(profile) {
    if (!profile.endpoint) return { status: 'error', detail: 'gateway connection has no endpoint' };
    if (profile.authState !== 'no-auth' && profile.authState !== 'configured') {
      return { status: 'no_auth', detail: 'gateway auth is not admissible' };
    }
    if (profile.authState === 'configured' && !profile.apiKey) {
      return { status: 'no_auth', detail: 'gateway credential is missing' };
    }
    let url: URL;
    try {
      const base = profile.endpoint.endsWith('/') ? profile.endpoint : `${profile.endpoint}/`;
      url = new URL('/v1/models', base);
    } catch {
      return { status: 'error', detail: 'gateway endpoint is not a URL' };
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if (profile.apiKey) headers.authorization = `Bearer ${profile.apiKey}`;
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403) return { status: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
      if (res.status === 404 || res.status === 405) return { status: 'enumeration_unavailable', detail: `model enumeration unavailable (HTTP ${res.status})` };
      if (res.status === 429) return { status: 'error', detail: 'rate limited during discovery (HTTP 429)' };
      if (!res.ok) return { status: 'error', detail: `models list HTTP ${res.status}` };
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return { status: 'error', detail: 'models list was not JSON' };
      }
      const data = (body as { data?: unknown }).data;
      if (!Array.isArray(data)) return { status: 'error', detail: 'models list has no data array' };
      const models: string[] = [];
      for (const item of data) {
        if (!item || typeof item !== 'object') continue;
        const id = (item as { id?: unknown }).id;
        if (typeof id !== 'string') continue;
        const trimmed = id.trim();
        if (trimmed) models.push(trimmed);
      }
      return { status: 'ok', models: [...new Set(models)].sort() };
    } catch (err) {
      return { status: 'error', detail: safeDetail((err as Error).message, profile) };
    }
  },

  async openaiResponses(profile) {
    if (profile.authState !== 'configured') {
      return { status: 'no_auth', detail: 'openai-responses auth is not admissible' };
    }
    if (!profile.apiKey) return { status: 'no_auth', detail: 'openai-responses credential is missing' };
    if (profile.endpoint !== 'https://api.openai.com') {
      return { status: 'error', detail: 'openai-responses endpoint must be https://api.openai.com' };
    }
    try {
      const res = await fetch('https://api.openai.com/v1/models', {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${profile.apiKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403) return { status: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
      if (res.status === 404 || res.status === 405) return { status: 'enumeration_unavailable', detail: `model enumeration unavailable (HTTP ${res.status})` };
      if (res.status === 429) return { status: 'error', detail: 'rate limited during discovery (HTTP 429)' };
      if (!res.ok) return { status: 'error', detail: `models list HTTP ${res.status}` };
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return { status: 'error', detail: 'models list was not JSON' };
      }
      const data = (body as { data?: unknown }).data;
      if (!Array.isArray(data)) return { status: 'error', detail: 'models list has no data array' };
      const models: string[] = [];
      for (const item of data) {
        if (!item || typeof item !== 'object') continue;
        const row = item as { id?: unknown; slug?: unknown; visibility?: unknown };
        if (row.visibility !== undefined) {
          if (row.visibility !== 'list') continue;
          if (typeof row.slug === 'string' && row.slug.trim()) models.push(row.slug.trim());
          continue;
        }
        if (typeof row.id === 'string' && row.id.trim()) models.push(row.id.trim());
      }
      return { status: 'ok', models: [...new Set(models)].sort() };
    } catch (err) {
      const code = (err as { cause?: { code?: string }; code?: string }).code
        ?? (err as { cause?: { code?: string } }).cause?.code;
      if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH') {
        return { status: 'error', detail: 'local-unreachable' };
      }
      return { status: 'error', detail: safeDetail((err as Error).message, profile) };
    }
  },

  async geminiGenerate(profile) {
    if (profile.authState !== 'configured') {
      return { status: 'no_auth', detail: 'gemini-generate auth is not admissible' };
    }
    if (!profile.apiKey) return { status: 'no_auth', detail: 'gemini-generate credential is missing' };
    if (profile.endpoint !== 'https://generativelanguage.googleapis.com') {
      return { status: 'error', detail: 'gemini-generate endpoint must be https://generativelanguage.googleapis.com' };
    }
    try {
      const models: string[] = [];
      const seenTokens = new Set<string>();
      let pageToken: string | undefined;
      let truncated = false;
      for (let page = 0; page < 50; page++) {
        const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
        const headers: Record<string, string> = { accept: 'application/json' };
        if (profile.credentialKind === 'oauth') {
          headers.authorization = `Bearer ${profile.apiKey}`;
          if (profile.userProject) headers['x-goog-user-project'] = profile.userProject;
        } else {
          url.searchParams.set('key', profile.apiKey);
        }
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          return { status: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
        }
        if (res.status === 404 || res.status === 405) {
          return { status: 'enumeration_unavailable', detail: `model enumeration unavailable (HTTP ${res.status})` };
        }
        if (res.status === 429) return { status: 'error', detail: 'rate limited during discovery (HTTP 429)' };
        if (!res.ok) return { status: 'error', detail: `models list HTTP ${res.status}` };
        const body = (await res.json()) as { models?: { name?: string }[]; nextPageToken?: string };
        for (const m of body.models ?? []) {
          const name = (m.name ?? '').replace(/^models\//, '');
          if (name && !name.includes('/') && !name.includes('\\') && !name.includes('..') && !name.includes(':')) models.push(name);
        }
        const next = body.nextPageToken;
        if (!next) break;
        if (seenTokens.has(next)) { truncated = true; break; }
        seenTokens.add(next);
        pageToken = next;
        if (page === 49) truncated = true;
      }
      return {
        status: 'ok',
        models: [...new Set(models)].sort(),
        ...(truncated ? { detail: 'model list may be incomplete (pagination limit reached)' } : {}),
      };
    } catch (err) {
      const code = (err as { cause?: { code?: string }; code?: string }).code
        ?? (err as { cause?: { code?: string } }).cause?.code;
      if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH') {
        return { status: 'error', detail: 'local-unreachable' };
      }
      return { status: 'error', detail: safeDetail((err as Error).message, profile) };
    }
  },

  async cliStatus(profile) {
    const provider = createProvider(profile.id, {
      transport: profile.transport,
      api_key: profile.apiKey,
      base_url: profile.baseUrl,
    });
    try {
      return await provider.checkAvailability();
    } finally {
      await provider.dispose?.();
    }
  },
};

function bearerOf(value: CredentialValue | null | undefined): string | undefined {
  if (!value) return undefined;
  if (value.kind === 'api-key') return value.apiKey;
  if (value.kind === 'oauth') return value.accessToken;
  return undefined;
}

/** Opens the auth dir only when a credential is actually looked up. */
export function defaultGatewayCredentials(): GatewayCredentialReader {
  let store: CredentialStore | undefined;
  let broken = false;
  const load = (id: string) => {
    if (broken) return undefined;
    try {
      store ??= new CredentialStore(resolveAuthDir());
      return store.load({ store: 'witan', id });
    } catch {
      broken = true;
      return undefined;
    }
  };
  return {
    exists(id) { return load(id) !== undefined; },
    bearer(id) { return bearerOf(load(id)?.value); },
    kind(id) {
      const value = load(id)?.value;
      if (!value) return undefined;
      return value.kind === 'api-key' || value.kind === 'oauth' ? value.kind : undefined;
    },
    accountId(id) {
      const value = load(id)?.value;
      return value && value.kind === 'oauth' ? value.accountId : undefined;
    },
  };
}

function connectionSource(
  transport: string,
  id: string,
  participant: ParticipantConfig,
  config: WitanConfig,
  creds: GatewayCredentialReader,
  freeTier: FreeTier,
  quotaGroup: string | undefined,
): SourceProfile {
  const name = participant.connection;
  const conn = name ? config.connections?.[name] : undefined;
  const base: SourceProfile = { id, transport, endpoint: conn?.endpoint, quotaGroup, freeTier };
  if (!name || !conn) return { ...base, authState: 'invalid' };
  const resolved = resolveConnection(name, conn, config.auth, {
    credentialExists: (ref) => ref.store === 'witan' && creds.exists(ref.id),
  });
  if (resolved.auth.state === 'no-auth') return { ...base, authState: 'no-auth' };
  if (resolved.auth.state === 'unknown') return { ...base, authState: 'unknown' };
  if (resolved.auth.state === 'invalid') return { ...base, authState: 'invalid' };
  return {
    ...base,
    authState: 'configured',
    apiKey: creds.bearer(resolved.auth.credentialRef.id),
    credentialKind: creds.kind?.(resolved.auth.credentialRef.id),
    userProject: creds.accountId?.(resolved.auth.credentialRef.id),
  };
}

/** Derive one source profile per configured participant. */
export function deriveSources(config: WitanConfig, creds?: GatewayCredentialReader): SourceProfile[] {
  const reader = creds ?? { exists: () => false, bearer: () => undefined };
  return Object.entries(config.participants).map(([id, p]) => {
    const freeTier: FreeTier = p.free_tier === true ? 'yes' : p.free_tier === false ? 'no' : 'unknown';
    if (p.transport === 'gateway' || p.transport === 'openai-responses' || p.transport === 'gemini-generate') {
      return connectionSource(p.transport, id, p, config, reader, freeTier, p.quota_group);
    }
    return {
      id,
      transport: p.transport,
      baseUrl: p.base_url,
      apiKey: p.api_key,
      quotaGroup: p.quota_group,
      freeTier,
    };
  });
}

/** Zero-tool admission for a transport, via its provider's declared toolPolicy. */
export function transportAdmitted(profile: SourceProfile): boolean {
  // GatewayApiProvider is tool-free by construction. Constructing one
  // needs a model and a gateway context, which a connection source does
  // not have yet. Admission of the transport does not check auth.
  if (profile.transport === 'gateway' || profile.transport === 'openai-responses' || profile.transport === 'gemini-generate') return true;
  try {
    const provider = createProvider(profile.id, {
      transport: profile.transport,
      api_key: profile.apiKey,
      base_url: profile.baseUrl,
    });
    return provider.toolPolicy === 'disabled';
  } catch {
    return false;
  }
}

function annotate(source: string, transport: string, models: string[], verified: boolean): DiscoveredModel[] {
  return models.map((model) => ({
    source,
    model,
    verified,
    catalog: lookupCatalog(transport, model),
  }));
}

export async function discoverSource(
  profile: SourceProfile,
  listers: TransportListers = defaultListers
): Promise<SourceDiscovery> {
  const base = {
    source: profile.id,
    transport: profile.transport,
    admitted: transportAdmitted(profile),
    freeTier: profile.freeTier,
  };
  switch (profile.transport) {
    case 'openai-compatible': {
      const r = await listers.openaiCompatible(profile);
      if (r.status === 'ok') {
        return { ...base, status: 'ok', detail: safeDetail(r.detail, profile), models: annotate(profile.id, profile.transport, r.models ?? [], true) };
      }
      if (r.status === 'enumeration_unavailable') {
        // Fall back to catalog-known models, clearly marked unverified.
        const known = catalogModelsForTransport(profile.transport);
        return {
          ...base,
          status: 'enumeration_unavailable',
          detail: safeDetail(r.detail, profile),
          models: annotate(profile.id, profile.transport, known, false),
        };
      }
      return { ...base, status: r.status, detail: safeDetail(r.detail, profile), models: [] };
    }
    case 'gemini-api': {
      const r = await listers.gemini(profile);
      if (r.status === 'ok') {
        return { ...base, status: 'ok', detail: safeDetail(r.detail, profile), models: annotate(profile.id, profile.transport, r.models ?? [], true) };
      }
      if (r.status === 'enumeration_unavailable') {
        const known = catalogModelsForTransport(profile.transport);
        return {
          ...base,
          status: 'enumeration_unavailable',
          detail: safeDetail(r.detail, profile),
          models: annotate(profile.id, profile.transport, known, false),
        };
      }
      return { ...base, status: r.status, detail: safeDetail(r.detail, profile), models: [] };
    }
    case 'gemini-generate': {
      const r = await listers.geminiGenerate(profile);
      if (r.status === 'ok') {
        return { ...base, status: 'ok', detail: safeDetail(r.detail, profile), models: annotate(profile.id, profile.transport, r.models ?? [], true) };
      }
      return { ...base, status: r.status, detail: safeDetail(r.detail, profile), models: [] };
    }
    case 'openai-responses': {
      const r = await listers.openaiResponses(profile);
      if (r.status === 'ok') {
        return { ...base, status: 'ok', detail: safeDetail(r.detail, profile), models: annotate(profile.id, profile.transport, r.models ?? [], true) };
      }
      return { ...base, status: r.status, detail: safeDetail(r.detail, profile), models: [] };
    }
    case 'gateway': {
      const r = await listers.gateway(profile);
      if (r.status === 'ok') {
        return { ...base, status: 'ok', detail: safeDetail(r.detail, profile), models: annotate(profile.id, profile.transport, r.models ?? [], true) };
      }
      // No catalog of gateway model names. An unavailable list is empty.
      return { ...base, status: r.status, detail: safeDetail(r.detail, profile), models: [] };
    }
    case 'codex-cli':
    case 'claude-code': {
      // No reliable live enumeration: catalog is the source of truth,
      // binary status comes from the provider's own availability check.
      const known = catalogModelsForTransport(profile.transport);
      let status: DiscoveryStatus = 'ok';
      let detail: string | undefined = 'catalog data, not verified live';
      try {
        const s = await listers.cliStatus(profile);
        if (!s.available) {
          status = 'error';
          detail = safeDetail(s.detail ?? s.reason ?? 'CLI unavailable', profile);
        }
      } catch (err) {
        status = 'error';
        detail = safeDetail((err as Error).message, profile);
      }
      return { ...base, status, detail, models: annotate(profile.id, profile.transport, known, false) };
    }
    case 'mock':
      return { ...base, status: 'ok', models: annotate(profile.id, profile.transport, ['mock'], true) };
    default:
      return { ...base, status: 'error', detail: `unsupported transport "${profile.transport}"`, models: [] };
  }
}

/** Discover all sources; per-source failures never abort the whole run. */
export async function discoverAll(
  config: WitanConfig,
  listers: TransportListers = defaultListers,
  creds?: GatewayCredentialReader,
): Promise<SourceDiscovery[]> {
  const reader = creds ?? defaultGatewayCredentials();
  const results: SourceDiscovery[] = [];
  for (const [id, participant] of Object.entries(config.participants)) {
    // Derivation belongs inside the isolation boundary too: YAML may contain nulls.
    let profile: SourceProfile = { id, transport: 'unknown', freeTier: 'unknown' };
    try {
      if (!participant || typeof participant !== 'object' || Array.isArray(participant) ||
          typeof participant.transport !== 'string') {
        throw new Error(`Invalid participant "${id}": expected an object with a transport string`);
      }
      [profile] = deriveSources({ ...config, participants: { [id]: participant } }, reader);
      results.push(await discoverSource(profile, listers));
    } catch (err) {
      results.push({
        source: profile.id,
        transport: profile.transport,
        status: 'error',
        detail: safeDetail((err as Error).message, profile),
        admitted: false,
        freeTier: profile.freeTier,
        models: [],
      });
    }
  }
  return results;
}
