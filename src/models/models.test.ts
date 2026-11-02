import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookupCatalog, resolveReasoningEffort, catalogModelsForTransport } from './catalog.js';
import { discoverAll, defaultListers, deriveSources, type TransportListers } from './discovery.js';
import { getProfile } from '../gateway/profiles.js';
import { parseSelections, participantIdFor, buildSave, runModelsCommand, type Selection } from './command.js';
import { editConfigText, writeConfigAtomic, inheritConnection, readRawConfig, rawParticipant, type RawConfigFile } from '../config/edit.js';
import { loadConfig, validateConfig } from '../config/loader.js';
import { deliberate } from '../deliberation/protocol.js';
import { MockProvider } from '../providers/mock.js';
import type { WitanConfig } from '../config/types.js';

afterEach(() => vi.restoreAllMocks());

describe('catalog', () => {
  it('distinguishes unknown from unsupported', () => {
    expect(lookupCatalog('openai-compatible', 'no-such-model')).toBeUndefined();
    expect(lookupCatalog('mock', 'mock')?.reasoningEffortOptions).toEqual([]);
  });
  it('lists catalog models per transport', () => {
    expect(catalogModelsForTransport('codex-cli')).toContain('gpt-6.1-sol');
    expect(catalogModelsForTransport('gemini-api')).toContain('gemini-3.8-flash');
    expect(catalogModelsForTransport('claude-code').length).toBeGreaterThan(0);
  });
});

describe('resolveReasoningEffort', () => {
  it('passes a valid native value through unchanged', () => {
    const r = resolveReasoningEffort('codex-cli', 'gpt-6.1-sol', 'xhigh');
    expect(r.state).toBe('ok');
    if (r.state === 'ok') expect(r.effective).toBe('xhigh');
  });
  it('rejects a non-native value with fallback to provider default', () => {
    expect(resolveReasoningEffort('gemini-api', 'gemini-3.8-flash', 'xhigh').state).toBe('invalid');
  });
  it('rejects any value for a verified-unsupported model', () => {
    expect(resolveReasoningEffort('mock', 'mock', 'high').state).toBe('invalid');
  });
  it('keeps but flags values for unknown models', () => {
    expect(resolveReasoningEffort('openai-compatible', 'some-new-model', 'high').state).toBe('unverified');
  });
  it('treats missing value as unset', () => {
    expect(resolveReasoningEffort('mock', 'mock', undefined).state).toBe('unset');
  });
});

describe('load-time effort resolution', () => {
  it('strips an invalid stored effort with a warning instead of crashing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, [
      'version: 1',
      'participants:',
      '  m1: { transport: mock, model: mock, reasoning_effort: bogus }',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ].join('\n'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cfg = loadConfig(p);
    expect(cfg.participants.m1.reasoning_effort).toBeUndefined();
    expect(errSpy.mock.calls.flat().join(' ')).toContain('reasoning_effort');
    expect(() => validateConfig(cfg)).not.toThrow();
  });
  it('keeps a valid native effort', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, [
      'version: 1',
      'participants:',
      '  g: { transport: codex-cli, model: gpt-6.1-sol, reasoning_effort: xhigh }',
      'roles: { deliberators: [g], decider: g, summarizer: g, verifier: g }',
      '',
    ].join('\n'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(loadConfig(p).participants.g.reasoning_effort).toBe('xhigh');
  });
});

const stubListers = (overrides: Partial<TransportListers> = {}): TransportListers => ({
  openaiCompatible: async () => ({ status: 'ok', models: ['gpt-6.1-sol', 'other-model'] }),
  gemini: async () => ({ status: 'no_auth', detail: 'models list rejected (HTTP 403)' }),
  cliStatus: async () => ({ available: true, detail: 'binary ok' }),
  gateway: async () => ({ status: 'ok', models: [] }),
  openaiResponses: async () => ({ status: 'ok', models: [] }),
  geminiGenerate: async () => ({ status: 'ok', models: [] }),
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

  it('distinguishes explicit free_tier false from unset', async () => {
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        a: { transport: 'mock', free_tier: false },
        b: { transport: 'mock' },
      },
      roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
    };
    const results = await discoverAll(cfg, stubListers());
    expect(results.find((r) => r.source === 'a')!.freeTier).toBe('no');
    expect(results.find((r) => r.source === 'b')!.freeTier).toBe('unknown');
  });
});

describe('discovery credential redaction', () => {
  const apiKey = 'synthetic-secret-123';
  const profile = { id: 'relay', transport: 'openai-compatible', apiKey, freeTier: 'unknown' as const };
  const message = `Invalid credential ${apiKey}; repeated ${apiKey}; Bearer echoed-token; api_key=echoed-key&other=value`;

  function expectRedacted(detail: string | undefined) {
    expect(detail).toContain('[REDACTED]');
    for (const secret of [apiKey, 'echoed-token', 'echoed-key']) {
      expect(detail).not.toContain(secret);
    }
  }

  it.each([401, 400, 500])('redacts SDK HTTP %i errors while preserving the status', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ error: { message } }),
      { status, headers: { 'content-type': 'application/json' } }
    ));
    const result = await defaultListers.openaiCompatible(profile);
    expect(result.status).toBe(status === 401 ? 'no_auth' : 'error');
    expect(result.detail).toContain(String(status));
    expect(result.detail).toContain('Invalid credential');
    expectRedacted(result.detail);
  });

  it('redacts Gemini network errors, including URL credentials', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(`Network failure: ${message}; ?key=echoed-key`));
    const result = await defaultListers.gemini(profile);
    expect(result.status).toBe('error');
    expect(result.detail).toContain('Network failure');
    expectRedacted(result.detail);
  });

  it('keeps SDK network failures informative without leaking credentials', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(message));
    const result = await defaultListers.openaiCompatible(profile);
    expect(result.status).toBe('error');
    expect(result.detail).toContain('Connection error');
    expect(result.detail).not.toContain(apiKey);
  });

  it('redacts full credentials before truncating long messages', async () => {
    const longKey = 'secret-'.repeat(40);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(`Network failure: ${longKey}`));
    const result = await defaultListers.gemini({ ...profile, apiKey: longKey });
    expect(result.detail).toBe('Network failure: [REDACTED]');
  });

  it.each(['openai-compatible', 'gemini-api', 'codex-cli'])('redacts returned and thrown %s diagnostics', async (transport) => {
    const cfg = twoSourceConfig();
    cfg.participants = { relay: { transport, api_key: apiKey } };
    for (const throws of [false, true]) {
      const fail = () => { throw new Error(message); };
      const listers = stubListers({
        openaiCompatible: async () => throws ? fail() : { status: 'error', detail: message },
        gemini: async () => throws ? fail() : { status: 'error', detail: message },
        cliStatus: async () => throws ? fail() : { available: false, detail: message },
      });
      const [result] = await discoverAll(cfg, listers);
      expect(result.status).toBe('error');
      expect(result.detail).toContain('Invalid credential');
      expectRedacted(result.detail);
    }
  });
});

describe('selections and participant ids', () => {
  it('parses source/model@effort and deduplicates identical selections', () => {
    expect(parseSelections('relay/gpt-6.1-sol@xhigh, gem/gemini-3.8-flash, relay/gpt-6.1-sol@xhigh')).toEqual([
      { source: 'relay', model: 'gpt-6.1-sol', effort: 'xhigh' },
      { source: 'gem', model: 'gemini-3.8-flash', effort: undefined },
    ]);
  });
  it('rejects conflicting efforts for the same selection', () => {
    expect(() => parseSelections('a/mock@high,a/mock@low')).toThrow(/Conflicting/);
  });
  it('rejects malformed selections', () => {
    expect(() => parseSelections('noslash')).toThrow();
  });
  it('reuses the source id ONLY for its own configured model', () => {
    const raw = { participants: { relay: { transport: 'openai-compatible', model: 'gpt-6.1-sol' } } };
    expect(participantIdFor(raw, { source: 'relay', model: 'gpt-6.1-sol' })).toBe('relay');
    expect(participantIdFor(raw, { source: 'relay', model: 'other-model' })).toBe('relay-other-model');
  });
  it('never reuses the source id when the source has no configured model', () => {
    const raw = { participants: { relay: { transport: 'openai-compatible' } } };
    expect(participantIdFor(raw, { source: 'relay', model: 'm-one' })).toBe('relay-m-one');
    expect(participantIdFor(raw, { source: 'relay', model: 'm-two' })).toBe('relay-m-two');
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

describe('source-level config editing (splice-based)', () => {
  it('adds a participant without expanding env refs, dropping comments, or touching other sections', () => {
    const out = editConfigText(SAMPLE, {
      newParticipants: {
        'relay-other-model': { transport: 'openai-compatible', base_url: 'https://example.invalid/v1', api_key: '${MY_KEY}', model: 'other-model' },
      },
    });
    expect(out).toContain('${MY_KEY}');
    expect(out).not.toMatch(/api_key: (?!['"]?\$\{)/m); // every api_key stays a reference
    expect(out).toContain('# my witan config');
    // Untouched sections are byte-identical.
    const head = SAMPLE.slice(0, SAMPLE.indexOf('participants:'));
    expect(out.startsWith(head)).toBe(true);
    const tail = SAMPLE.slice(SAMPLE.indexOf('roles:'));
    expect(out.endsWith(tail)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, out);
    const loaded = loadConfig(p);
    expect(loaded.participants['relay-other-model'].model).toBe('other-model');
  });

  it('patches only the named fields and preserves system_prompt byte-for-byte', () => {
    const withPrompt = SAMPLE.replace(
      '  m1: { transport: mock }',
      '  m1:\n    transport: mock\n    model: mock\n    system_prompt: "keep me exactly"\n    reasoning_effort: high'
    );
    const out = editConfigText(withPrompt, {
      patchParticipants: { m1: { reasoning_effort: null } },
    });
    expect(out).toContain('system_prompt: "keep me exactly"');
    expect(out).not.toContain('reasoning_effort');
    expect(out).toContain('transport: mock');
    const out2 = editConfigText(withPrompt, {
      patchParticipants: { m1: { model: 'mock', reasoning_effort: 'low' } },
    });
    // mock catalog says unsupported, but edit layer is dumb transport: value replaced in place
    expect(out2).toContain('reasoning_effort: low');
    expect(out2).toContain('system_prompt: "keep me exactly"');
  });

  it('replaces roles and validates; invalid edits leave the file byte-identical', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, SAMPLE);
    const out = editConfigText(SAMPLE, {
      roles: { deliberators: ['relay', 'm1'], decider: 'relay', summarizer: 'm1', verifier: 'm1' },
    });
    writeConfigAtomic(p, out, SAMPLE);
    const loaded = loadConfig(p);
    expect(loaded.roles.deliberators).toEqual(['relay', 'm1']);
    expect(() => validateConfig(loaded)).not.toThrow();

    const bad = editConfigText(SAMPLE, {
      roles: { deliberators: ['ghost'], decider: 'ghost', summarizer: 'ghost', verifier: 'ghost' },
    });
    expect(() => writeConfigAtomic(p, bad, out)).toThrow();
    expect(readFileSync(p, 'utf-8')).toBe(out);
    expect(existsSync(`${p}.tmp-${process.pid}`)).toBe(false);
  });

  it.each([0o600, 0o640, 0o4600])('preserves original permission bits %i on save', (mode) => {
    const rawFile = rawFileOf(SAMPLE);
    chmodSync(rawFile.path, mode);
    const out = editConfigText(rawFile.text, { patchParticipants: { m1: { model: 'mock' } } });
    writeConfigAtomic(rawFile.path, out, rawFile.text);
    expect(statSync(rawFile.path).mode & 0o7777).toBe(mode);
    expect(readFileSync(rawFile.path, 'utf-8')).toBe(out);
    expect(loadConfig(rawFile.path).participants.m1.model).toBe('mock');
  });

  it('creates new config files with mode 0600', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'witan-edit-')), 'config.yaml');
    writeConfigAtomic(p, SAMPLE, null);
    expect(statSync(p).mode & 0o7777).toBe(0o600);
    expect(readFileSync(p, 'utf-8')).toBe(SAMPLE);
  });

  it('refuses a stale save and leaves concurrent changes untouched', () => {
    const rawFile = rawFileOf(SAMPLE);
    const out = editConfigText(rawFile.text, { patchParticipants: { m1: { model: 'mock' } } });
    const concurrent = `${SAMPLE}# concurrent edit\n`;
    writeFileSync(rawFile.path, concurrent);
    expect(() => writeConfigAtomic(rawFile.path, out, rawFile.text)).toThrow(/Config conflict:.*Reload.*retry/);
    expect(readFileSync(rawFile.path, 'utf-8')).toBe(concurrent);
    expect(existsSync(`${rawFile.path}.tmp-${process.pid}`)).toBe(false);
  });

  it('refuses to recreate a config deleted since the base read', () => {
    const rawFile = rawFileOf(SAMPLE);
    rmSync(rawFile.path);
    expect(() => writeConfigAtomic(rawFile.path, SAMPLE, rawFile.text)).toThrow(/Config conflict/);
    expect(existsSync(rawFile.path)).toBe(false);
    expect(existsSync(`${rawFile.path}.tmp-${process.pid}`)).toBe(false);
  });

  it('refuses to overwrite a config created since the base read', () => {
    const rawFile = rawFileOf(SAMPLE);
    expect(() => writeConfigAtomic(rawFile.path, SAMPLE, null)).toThrow(/Config conflict/);
    expect(readFileSync(rawFile.path, 'utf-8')).toBe(SAMPLE);
  });

  it('detects edits made while the models command awaits discovery', async () => {
    const rawFile = rawFileOf(SAMPLE);
    const concurrent = `${SAMPLE}# credentials rotated during discovery\n`;
    const listers = stubListers({
      openaiCompatible: async () => {
        writeFileSync(rawFile.path, concurrent);
        return { status: 'ok', models: ['other-model'] };
      },
    });
    await expect(runModelsCommand({ config: rawFile.path, models: 'relay/other-model' }, { listers }))
      .rejects.toThrow(/Config conflict/);
    expect(readFileSync(rawFile.path, 'utf-8')).toBe(concurrent);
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

function rawFileOf(text: string): RawConfigFile {
  const dir = mkdtempSync(join(tmpdir(), 'witan-save-'));
  const p = join(dir, 'config.yaml');
  writeFileSync(p, text);
  return readRawConfig(p);
}

describe('buildSave', () => {
  it('rejects a derived id that is already occupied by a different connection', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  a: { transport: mock, model: old }',
      '  a-mock: { transport: codex-cli, model: gpt-6.1-sol }',
      'roles: { deliberators: [a], decider: a, summarizer: a, verifier: a }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers());
    const selections: Selection[] = [
      { source: 'a', model: 'mock' },            // -> id "a-mock", already the codex-cli entry
      { source: 'a-mock', model: 'gpt-6.1-sol' }, // -> id "a-mock" (its own model)
    ];
    expect(() => buildSave(rawFile, discoveries, selections, true, cfg)).toThrow(/already exists with a different connection/);
  });

  it('rejects two selections in one batch that derive the same id', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  s1: { transport: mock, model: x }',
      '  s1-mock: { transport: mock, model: mock }',
      'roles: { deliberators: [s1], decider: s1, summarizer: s1, verifier: s1 }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers());
    // s1/mock derives the new id "s1-mock"; s1-mock/mock IS "s1-mock" (its own model).
    expect(() => buildSave(rawFile, discoveries, [
      { source: 's1', model: 'mock' },
      { source: 's1-mock', model: 'mock' },
    ], false, cfg)).toThrow(/collision/);
  });

  it('does not collapse two models from a model-less source; inherits quota_group', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  relay: { transport: openai-compatible, api_key: k, quota_group: acct-1 }',
      'roles: { deliberators: [relay], decider: relay, summarizer: relay, verifier: relay }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers({
      openaiCompatible: async () => ({ status: 'ok', models: ['m-one', 'm-two'] }),
    }));
    const plan = buildSave(rawFile, discoveries, [
      { source: 'relay', model: 'm-one' },
      { source: 'relay', model: 'm-two' },
    ], false, cfg);
    expect(Object.keys(plan.newParticipants).sort()).toEqual(['relay-m-one', 'relay-m-two']);
    expect(plan.newParticipants['relay-m-one'].quota_group).toBe('acct-1');
    expect(plan.newParticipants['relay-m-two'].quota_group).toBe('acct-1');
  });

  it('refuses activation of a CLI participant but allows saving it as a candidate', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  gpt: { transport: codex-cli }',
      'roles: { deliberators: [gpt], decider: gpt, summarizer: gpt, verifier: gpt }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers());
    const sel: Selection[] = [{ source: 'gpt', model: 'gpt-6.1-sol' }];
    expect(() => buildSave(rawFile, discoveries, sel, true, cfg)).toThrow(/Activation refused/);
    const plan = buildSave(rawFile, discoveries, sel, false, cfg);
    expect(plan.savedIds).toEqual(['gpt-gpt-6.1-sol']);
    expect(plan.roles).toBeUndefined();
  });

  it('refuses to retarget a participant id occupied by an earlier save (review R2)', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  s: { transport: openai-compatible, api_key: k }',
      '  s-a-b: { transport: openai-compatible, api_key: k, model: a/b }',
      'roles: { deliberators: [s], decider: s, summarizer: s, verifier: s }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers({
      openaiCompatible: async () => ({ status: 'ok', models: ['a-b'] }),
    }));
    // "s" + model "a-b" derives id "s-a-b", which already holds model "a/b".
    expect(() => buildSave(rawFile, discoveries, [{ source: 's', model: 'a-b' }], false, cfg))
      .toThrow(/refusing to retarget/);
  });

  it('same model under two different sources stays two participants (acceptance 7)', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  one: { transport: openai-compatible, api_key: k1, base_url: https://a.invalid/v1, quota_group: acct-a }',
      '  two: { transport: openai-compatible, api_key: k2, base_url: https://b.invalid/v1, quota_group: acct-b }',
      'roles: { deliberators: [one], decider: one, summarizer: one, verifier: one }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers({
      openaiCompatible: async () => ({ status: 'ok', models: ['shared-model'] }),
    }));
    const plan = buildSave(rawFile, discoveries, [
      { source: 'one', model: 'shared-model' },
      { source: 'two', model: 'shared-model' },
    ], true, cfg);
    expect(plan.savedIds.sort()).toEqual(['one-shared-model', 'two-shared-model']);
    expect(plan.newParticipants['one-shared-model'].quota_group).toBe('acct-a');
    expect(plan.newParticipants['two-shared-model'].quota_group).toBe('acct-b');
    expect(plan.roles?.deliberators.sort()).toEqual(['one-shared-model', 'two-shared-model']);
  });
});

describe('edit splice edge cases (review R2)', () => {
  it('coalesces same-offset insertions: a patched field lands on its own participant, not the appended one', () => {
    const text = [
      'version: 1',
      'participants:',
      '  s:',
      '    transport: openai-compatible',
      '    api_key: k',
      '    model: gpt-6.1-sol',
      'roles: { deliberators: [s], decider: s, summarizer: s, verifier: s }',
      '',
    ].join('\n');
    const out = editConfigText(text, {
      patchParticipants: { s: { reasoning_effort: 'xhigh' } },
      newParticipants: { 's-other': { transport: 'openai-compatible', api_key: 'k', model: 'other' } },
    });
    const dir = mkdtempSync(join(tmpdir(), 'witan-edge-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, out);
    const loaded = loadConfig(p);
    expect(loaded.participants.s.reasoning_effort).toBe('xhigh');
    expect(loaded.participants['s-other'].model).toBe('other');
    expect(loaded.participants['s-other'].reasoning_effort).toBeUndefined();
  });

  it('replaces a block-scalar model without gluing the next field', () => {
    const text = [
      'version: 1',
      'participants:',
      '  m1:',
      '    transport: mock',
      '    model: |-',
      '      old-model',
      '    system_prompt: keep',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ].join('\n');
    const out = editConfigText(text, { patchParticipants: { m1: { model: 'new-model' } } });
    const dir = mkdtempSync(join(tmpdir(), 'witan-edge-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, out);
    const loaded = loadConfig(p);
    expect(loaded.participants.m1.model).toBe('new-model');
    expect(loaded.participants.m1.system_prompt).toBe('keep');
  });

  it('removes a flow-map field when whitespace precedes the comma', () => {
    const text = [
      'version: 1',
      'participants:',
      '  m1: { transport: mock, reasoning_effort: high , model: mock }',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ].join('\n');
    const out = editConfigText(text, { patchParticipants: { m1: { reasoning_effort: null } } });
    const dir = mkdtempSync(join(tmpdir(), 'witan-edge-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, out);
    const loaded = loadConfig(p);
    expect(loaded.participants.m1.transport).toBe('mock');
    expect(loaded.participants.m1.model).toBe('mock');
    expect(loaded.participants.m1.reasoning_effort).toBeUndefined();
  });

  it('inserts into a flow map that already has a trailing comma', () => {
    const text = [
      'version: 1',
      'participants:',
      '  m1: { transport: mock, model: mock, }',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ].join('\n');
    const out = editConfigText(text, { patchParticipants: { m1: { reasoning_effort: 'low' } } });
    expect(out).not.toContain(',,');
    const dir = mkdtempSync(join(tmpdir(), 'witan-edge-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, out);
    // Assert on the raw file: load-time resolution would strip an effort
    // the catalog marks unsupported for mock, which is a separate concern.
    expect(rawParticipant(readRawConfig(p).raw, 'm1')?.reasoning_effort).toBe('low');
  });

  it('inserts two missing fields into a flow map as one comma-separated insertion (review R3)', () => {
    for (const entry of ['{ transport: mock }', '{ transport: mock, }']) {
      const text = [
        'version: 1',
        'participants:',
        `  m1: ${entry}`,
        'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
        '',
      ].join('\n');
      const out = editConfigText(text, { patchParticipants: { m1: { model: 'mock', reasoning_effort: 'low' } } });
      const dir = mkdtempSync(join(tmpdir(), 'witan-edge-'));
      const p = join(dir, 'config.yaml');
      writeFileSync(p, out);
      const raw = rawParticipant(readRawConfig(p).raw, 'm1');
      expect(raw?.model).toBe('mock');
      expect(raw?.reasoning_effort).toBe('low');
      expect(raw?.transport).toBe('mock');
    }
  });

  it('appends an indented roles section when none exists', () => {
    const text = [
      'version: 1',
      'participants:',
      '  m1: { transport: mock }',
      '',
    ].join('\n');
    const out = editConfigText(text, {
      roles: { deliberators: ['m1'], decider: 'm1', summarizer: 'm1', verifier: 'm1' },
    });
    const dir = mkdtempSync(join(tmpdir(), 'witan-edge-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, out);
    expect(loadConfig(p).roles).toEqual({ deliberators: ['m1'], decider: 'm1', summarizer: 'm1', verifier: 'm1' });
  });
});

describe('gemini pagination (review R2)', () => {
  it('merges pages and reports truncation on a repeated page token', async () => {
    const { defaultListers } = await import('./discovery.js');
    const profile = { id: 'g', transport: 'gemini-api', apiKey: 'k', freeTier: 'unknown' as const };
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls++;
      return {
        status: 200, ok: true,
        json: async () => ({ models: [{ name: `models/m${calls}` }], nextPageToken: 'same-token' }),
      };
    });
    const r = await defaultListers.gemini(profile);
    vi.unstubAllGlobals();
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('incomplete');
    expect(r.models).toEqual(['m1', 'm2']);
  });

  it('follows distinct page tokens to completion', async () => {
    const { defaultListers } = await import('./discovery.js');
    const profile = { id: 'g', transport: 'gemini-api', apiKey: 'k', freeTier: 'unknown' as const };
    const pages = [
      { models: [{ name: 'models/a' }], nextPageToken: 't2' },
      { models: [{ name: 'models/b' }] },
    ];
    let i = 0;
    vi.stubGlobal('fetch', async () => ({ status: 200, ok: true, json: async () => pages[i++] }));
    const r = await defaultListers.gemini(profile);
    vi.unstubAllGlobals();
    expect(r.status).toBe('ok');
    expect(r.detail).toBeUndefined();
    expect(r.models).toEqual(['a', 'b']);
  });
});
describe('runModelsCommand integration', () => {
  it('save + activate writes roles, and deliberate runs the saved set to completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-cmd-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, [
      'version: 1',
      'participants:',
      '  srcA: { transport: mock }',
      '  srcB: { transport: mock }',
      'roles: { deliberators: [srcA], decider: srcA, summarizer: srcA, verifier: srcA }',
      'deliberation: { max_rounds: 1 }',
      '',
    ].join('\n'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runModelsCommand({ config: p, models: 'srcA/mock,srcB/mock', activate: true });
    logSpy.mockRestore();

    const cfg = loadConfig(p);
    expect(Object.keys(cfg.participants)).toContain('srcA-mock');
    expect(Object.keys(cfg.participants)).toContain('srcB-mock');
    expect(cfg.roles.deliberators.sort()).toEqual(['srcA-mock', 'srcB-mock']);

    const fenced = (v: unknown) => '```json\n' + JSON.stringify(v) + '\n```';
    const action = { title: 'Implement', detail: 'Make the change', owner: 'executor', verification: 'Run the check' };
    const result = await deliberate('test topic', cfg, {
      createProvider: (id) => new MockProvider(id, {
        replies: (_call: number, _msgs: unknown, systemPrompt?: string) => {
          if (systemPrompt?.includes('approved_actions')) {
            return fenced({ conclusion: 'Decision conclusion', confidence: 'high', dissent: [], approved_actions: [action] });
          }
          if (systemPrompt?.includes('"passed"')) {
            return fenced({ passed: true, issues: [], corrected_summary: '' });
          }
          if (systemPrompt?.includes('candidates')) {
            return fenced({ conclusion: 'Summary conclusion', candidates: [] });
          }
          return 'argument text';
        },
      }),
    });
    expect(result.status).toBe('completed');
    expect(result.participants.sort()).toEqual(expect.arrayContaining(['srcA-mock', 'srcB-mock']));
  });
});

describe('magpie preset flow (S2)', () => {
  it('parses gateway model names: first slash splits source, rest is the model', () => {
    expect(parseSelections('magpie/codex/gpt-6.1-sol')).toEqual([
      { source: 'magpie', model: 'codex/gpt-6.1-sol', effort: undefined },
    ]);
  });
  it('derives a grammar-safe participant id from a gateway model name', () => {
    const raw = { participants: { magpie: { transport: 'openai-compatible', base_url: 'http://127.0.0.1:3425/v1', api_key: 'local' } } };
    expect(participantIdFor(raw, { source: 'magpie', model: 'codex/gpt-6.1-sol' })).toBe('magpie-codex-gpt-6.1-sol');
  });
  it('saves magpie models as gateway participants on the preset connection', async () => {
    const doc = [
      'version: 1',
      'participants:',
      '  m1: { transport: mock }',
      '  magpie: { transport: gateway, connection: magpie }',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      'connections:',
      '  magpie:',
      '    endpoint: http://127.0.0.1:3425',
      '    wire_protocol: chat',
      '    route_profile: openai-chat-v1',
      '    auth_ref: magpie',
      'auth:',
      '  magpie: { mode: none }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(doc);
    const cfg = loadConfig(rawFile.path);
    const listers = stubListers({
      gateway: async () => ({ status: 'ok', models: ['astra', 'codex/gpt-6.1-sol'] }),
    });
    const discoveries = await discoverAll(cfg, listers, { exists: () => false, bearer: () => { throw new Error('no credential'); } });
    const mag = discoveries.find((d) => d.source === 'magpie')!;
    expect(mag.status).toBe('ok');
    expect(mag.transport).toBe('gateway');
    expect(mag.admitted).toBe(true);
    expect(mag.models.map((m) => m.model).sort()).toEqual(['astra', 'codex/gpt-6.1-sol']);
    const plan = buildSave(rawFile, discoveries, [
      { source: 'magpie', model: 'codex/gpt-6.1-sol' },
      { source: 'magpie', model: 'astra' },
    ], true, cfg);
    expect(plan.newParticipants['magpie-codex-gpt-6.1-sol']).toEqual({
      transport: 'gateway', connection: 'magpie', model: 'codex/gpt-6.1-sol',
    });
    // astra is a model name, not a special participant shape.
    expect(plan.newParticipants['magpie-astra']).toEqual({
      transport: 'gateway', connection: 'magpie', model: 'astra',
    });
    expect(plan.newParticipants['magpie-astra'].quota_group).toBeUndefined();
    expect(plan.newParticipants['magpie-astra'].receipt_source).toBeUndefined();
    expect(plan.newParticipants['magpie-astra'].api_key).toBeUndefined();
    expect(plan.roles?.deliberators.sort()).toEqual(['magpie-astra', 'magpie-codex-gpt-6.1-sol']);
  });
  it('gateway discovery lists GET /v1/models and leaves the chat route profile unchanged', async () => {
    expect(getProfile('openai-chat-v1').routes.map((r) => `${r.incoming.method} ${r.incoming.path}`))
      .toEqual(['POST /v1/chat/completions']);
    const sentinel = 'WITAN_MAGPIE_SECRET_SENTINEL_7c2e';
    const seen: Array<{ method: string | undefined; url: string | undefined; auth: string | undefined; host: string | undefined }> = [];
    const server = createServer((req, res) => {
      seen.push({
        method: req.method,
        url: req.url,
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'astra', secret: sentinel },
          { id: 'codex/gpt-6.1-sol', owned_by: sentinel },
        ],
        accessToken: sentinel,
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('bind failed');
    try {
      const cfg = {
        version: 1,
        participants: { magpie: { transport: 'gateway', connection: 'magpie' } },
        roles: { deliberators: ['magpie'], decider: 'magpie', summarizer: 'magpie', verifier: 'magpie' },
        connections: {
          magpie: { endpoint: `http://127.0.0.1:${address.port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'magpie' },
        },
        auth: { magpie: { mode: 'none' as const } },
      };
      const [profile] = deriveSources(cfg);
      expect(profile.authState).toBe('no-auth');
      expect(profile.apiKey).toBeUndefined();
      const result = await defaultListers.gateway(profile);
      expect(result).toEqual({ status: 'ok', models: ['astra', 'codex/gpt-6.1-sol'] });
      expect(seen.map((hit) => `${hit.method} ${hit.url}`)).toEqual(['GET /v1/models']);
      expect(seen[0].auth).toBeUndefined();
      expect(seen[0].host).toBe(`127.0.0.1:${address.port}`);
      expect(JSON.stringify(result)).not.toContain(sentinel);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
  it('lists gateway-shaped /v1/models through the real openai-compatible lister', async () => {
    const body = { data: [{ id: 'claude/opus-5.5' }, { id: 'codex/gpt-6.1-sol' }], object: 'list' };
    try {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })));
      const result = await defaultListers.openaiCompatible({
        id: 'magpie', transport: 'openai-compatible', baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'local', freeTier: 'unknown',
      });
      expect(result.status).toBe('ok');
      expect(result.models).toEqual(['claude/opus-5.5', 'codex/gpt-6.1-sol']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('reports a down gateway as an isolated error, not a discovery crash', async () => {
    try {
      vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3425'), { cause: { code: 'ECONNREFUSED' } }); }));
      const result = await defaultListers.openaiCompatible({
        id: 'magpie', transport: 'openai-compatible', baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'local', freeTier: 'unknown',
      });
      expect(result.status).toBe('error');
      expect(result.models).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
