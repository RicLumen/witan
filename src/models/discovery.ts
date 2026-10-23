/**
 * Model discovery: per-source model listing with typed results.
 *
 * A "source" is a connection profile derived from an existing participant
 * entry (transport + endpoint + credentials). Discovery NEVER makes a
 * generation call — only model-list endpoints and local catalog data.
 * Failures are isolated per source: one bad source does not affect others.
 */
import OpenAI from 'openai';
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
  quotaGroup?: string;
  freeTier: FreeTier;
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

/** Derive one source profile per configured participant. */
export function deriveSources(config: WitanConfig): SourceProfile[] {
  return Object.entries(config.participants).map(([id, p]) => ({
    id,
    transport: p.transport,
    baseUrl: p.base_url,
    apiKey: p.api_key,
    quotaGroup: p.quota_group,
    freeTier: p.free_tier === true ? 'yes' : p.free_tier === false ? 'no' : 'unknown',
  }));
}

/** Zero-tool admission for a transport, via its provider's declared toolPolicy. */
export function transportAdmitted(profile: SourceProfile): boolean {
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
  listers: TransportListers = defaultListers
): Promise<SourceDiscovery[]> {
  const results: SourceDiscovery[] = [];
  for (const [id, participant] of Object.entries(config.participants)) {
    // Derivation belongs inside the isolation boundary too: YAML may contain nulls.
    let profile: SourceProfile = { id, transport: 'unknown', freeTier: 'unknown' };
    try {
      if (!participant || typeof participant !== 'object' || Array.isArray(participant) ||
          typeof participant.transport !== 'string') {
        throw new Error(`Invalid participant "${id}": expected an object with a transport string`);
      }
      [profile] = deriveSources({ ...config, participants: { [id]: participant } });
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
