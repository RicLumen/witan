import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookupCatalog, resolveReasoningEffort, catalogModelsForTransport } from './catalog.js';
import { discoverAll, type TransportListers } from './discovery.js';
import { parseSelections, participantIdFor } from './command.js';
import { editConfigText, writeConfigAtomic, inheritConnection, readRawConfig } from '../config/edit.js';
import { loadConfig, validateConfig } from '../config/loader.js';
import type { WitanConfig } from '../config/types.js';

describe('catalog', () => {
  it('distinguishes unknown from unsupported', () => {
    expect(lookupCatalog('openai-compatible', 'no-such-model')).toBeUndefined();
    expect(lookupCatalog('mock', 'mock')?.reasoningEffortOptions).toEqual([]);
  });
  it('lists catalog models per transport', () => {
    expect(catalogModelsForTransport('codex-cli')).toContain('gpt-6.1-sol');
    expect(catalogModelsForTransport('gemini-api')).toContain('gemini-3.8-flash');
  });
});

describe('resolveReasoningEffort', () => {
  it('passes a valid native value through unchanged', () => {
    const r = resolveReasoningEffort('codex-cli', 'gpt-6.1-sol', 'xhigh');
    expect(r.state).toBe('ok');
    if (r.state === 'ok') expect(r.effective).toBe('xhigh');
  });
  it('rejects a non-native value with fallback to provider default', () => {
    const r = resolveReasoningEffort('gemini-api', 'gemini-3.8-flash', 'xhigh');
    expect(r.state).toBe('invalid');
  });
  it('rejects any value for a verified-unsupported model', () => {
    expect(resolveReasoningEffort('mock', 'mock', 'high').state).toBe('invalid');
  });
  it('keeps but flags values for unknown models', () => {
    const r = resolveReasoningEffort('openai-compatible', 'some-new-model', 'high');
    expect(r.state).toBe('unverified');
  });
  it('treats missing value as unset', () => {
    expect(resolveReasoningEffort('mock', 'mock', undefined).state).toBe('unset');
  });
});

const stubListers = (overrides: Partial<TransportListers> = {}): TransportListers => ({
  openaiCompatible: async () => ({ status: 'ok', models: ['gpt-6.1-sol', 'other-model'] }),
  gemini: async () => ({ status: 'no_auth', detail: 'models list rejected (HTTP 403)' }),
  cliStatus: async () => ({ available: true, detail: 'binary ok' }),
  ...overrides,
});

const twoSourceConfig = (): WitanConfig => ({
  version: 1,
  participants: {
    relay: { transport: 'openai-compatible', api_key: 'sk-test', base_url: 'https://example.invalid/v1' },
    gem: { transport: 'gemini-api', api_key: 'k', model: 'gemini-3.8-flash', free_tier: true, quota_group: 'gem-free' },
  },
  roles: { deliberators: ['relay'], decider: 'relay', summarizer: 'relay', verifier: 'relay' },
});

describe('discovery', () => {
  it('isolates per-source failures and annotates from the catalog', async () => {
    const results = await discoverAll(twoSourceConfig(), stubListers());
    const relay = results.find((r) => r.source === 'relay')!;
    const gem = results.find((r) => r.source === 'gem')!;
    expect(relay.status).toBe('ok');
    expect(relay.models.map((m) => m.model)).toEqual(['gpt-6.1-sol', 'other-model']);
    expect(relay.models[0].catalog?.reasoningEffortOptions).toContain('xhigh');
    expect(relay.models[1].catalog).toBeUndefined(); // unknown, not unsupported
    expect(gem.status).toBe('no_auth');
    expect(gem.models).toEqual([]);
    expect(gem.freeTier).toBe('yes');
  });

  it('falls back to catalog models, marked unverified, when enumeration is unavailable', async () => {
    const listers = stubListers({
      openaiCompatible: async () => ({ status: 'enumeration_unavailable', detail: 'HTTP 404' }),
    });
    const results = await discoverAll(twoSourceConfig(), listers);
    const relay = results.find((r) => r.source === 'relay')!;
    expect(relay.status).toBe('enumeration_unavailable');
    expect(relay.models.length).toBeGreaterThan(0);
    expect(relay.models.every((m) => !m.verified)).toBe(true);
  });

  it('marks CLI transports as not admitted and mock as admitted', async () => {
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        gpt: { transport: 'codex-cli' },
        m: { transport: 'mock' },
      },
      roles: { deliberators: ['m'], decider: 'm', summarizer: 'm', verifier: 'm' },
    };
    const results = await discoverAll(cfg, stubListers());
    expect(results.find((r) => r.source === 'gpt')!.admitted).toBe(false);
    expect(results.find((r) => r.source === 'gpt')!.models.length).toBeGreaterThan(0);
    expect(results.find((r) => r.source === 'm')!.admitted).toBe(true);
  });
});

describe('selections and participant ids', () => {
  it('parses source/model@effort', () => {
    expect(parseSelections('relay/gpt-6.1-sol@xhigh, gem/gemini-3.8-flash')).toEqual([
      { source: 'relay', model: 'gpt-6.1-sol', effort: 'xhigh' },
      { source: 'gem', model: 'gemini-3.8-flash', effort: undefined },
    ]);
  });
  it('rejects malformed selections', () => {
    expect(() => parseSelections('noslash')).toThrow();
  });
  it('reuses the source id for its own model and suffixes others', () => {
    const raw = { participants: { relay: { transport: 'openai-compatible', model: 'gpt-6.1-sol' } } };
    expect(participantIdFor(raw, { source: 'relay', model: 'gpt-6.1-sol' })).toBe('relay');
    expect(participantIdFor(raw, { source: 'relay', model: 'other-model' })).toBe('relay-other-model');
  });
});

describe('inheritConnection', () => {
  it('copies connection + quota but not system_prompt, and keeps the raw key reference', () => {
    const entry = inheritConnection({
      transport: 'gemini-api',
      api_key: '${GOOGLE_API_KEY}',
      quota: { rpm: 5 },
      quota_group: 'gem-free',
      free_tier: true,
      system_prompt: 'be nice',
    });
    expect(entry.api_key).toBe('${GOOGLE_API_KEY}');
    expect(entry.quota_group).toBe('gem-free');
    expect(entry.system_prompt).toBeUndefined();
  });
});

const SAMPLE = `# my witan config — hand-edited, keep my comments
version: 1
participants:
  relay:
    transport: openai-compatible
    base_url: https://example.invalid/v1
    api_key: \${MY_KEY}
    model: gpt-6.1-sol
  m1: { transport: mock }
roles:
  deliberators: [m1]
  decider: m1
  summarizer: m1
  verifier: m1
deliberation: { max_rounds: 2 }
`;

describe('source-level config editing', () => {
  it('upserts a participant without expanding env refs or dropping comments', () => {
    const out = editConfigText(SAMPLE, {
      upsertParticipants: {
        'relay-other-model': { transport: 'openai-compatible', base_url: 'https://example.invalid/v1', api_key: '${MY_KEY}', model: 'other-model' },
      },
    });
    expect(out).toContain('${MY_KEY}');
    expect(out).not.toContain('sk-'); // no expanded secret materialized
    expect(out).toContain('# my witan config');
    expect(out).toContain('max_rounds: 2');
    const loaded = (() => {
      const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
      const p = join(dir, 'config.yaml');
      writeFileSync(p, out);
      return loadConfig(p);
    })();
    expect(loaded.participants['relay-other-model'].model).toBe('other-model');
    expect(loaded.participants.relay.api_key).toBe(process.env.MY_KEY ?? '');
  });

  it('replaces roles atomically and validates the result', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, SAMPLE);
    const out = editConfigText(SAMPLE, {
      roles: { deliberators: ['relay', 'm1'], decider: 'relay', summarizer: 'm1', verifier: 'm1' },
    });
    writeConfigAtomic(p, out);
    const loaded = loadConfig(p);
    expect(loaded.roles.deliberators).toEqual(['relay', 'm1']);
    expect(() => validateConfig(loaded)).not.toThrow();
  });

  it('refuses to write an invalid edit and leaves the file byte-identical', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, SAMPLE);
    const bad = editConfigText(SAMPLE, {
      roles: { deliberators: ['ghost'], decider: 'ghost', summarizer: 'ghost', verifier: 'ghost' },
    });
    expect(() => writeConfigAtomic(p, bad)).toThrow();
    expect(readFileSync(p, 'utf-8')).toBe(SAMPLE);
    expect(existsSync(`${p}.tmp-${process.pid}`)).toBe(false);
  });

  it('readRawConfig returns unexpanded participants', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, SAMPLE);
    const rawFile = readRawConfig(p);
    const relay = (rawFile.raw.participants as Record<string, { api_key?: string }>).relay;
    expect(relay.api_key).toBe('${MY_KEY}');
  });
});
