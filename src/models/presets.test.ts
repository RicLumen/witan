import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PRESETS, validatePresets, findPreset, presetEntry, planInstantiation, runPresetsCommand, LOCAL_PLACEHOLDER_KEY,
} from './presets.js';
import { discoverAll, type TransportListers } from './discovery.js';
import { runModelsCommand, buildSave } from './command.js';
import { readRawConfig, rawParticipant } from '../config/edit.js';
import { loadConfig } from '../config/loader.js';

afterEach(() => vi.restoreAllMocks());

const BASE = [
  'version: 1',
  'participants:',
  '  m1: { transport: mock }',
  'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
  '',
].join('\n');

function tempConfig(text: string = BASE): string {
  const dir = mkdtempSync(join(tmpdir(), 'witan-presets-'));
  const p = join(dir, 'config.yaml');
  writeFileSync(p, text);
  return p;
}

const stubListers = (overrides: Partial<TransportListers> = {}): TransportListers => ({
  openaiCompatible: async () => ({ status: 'ok', models: ['gpt-6.1-sol'] }),
  gemini: async () => ({ status: 'ok', models: ['gemini-3.8-flash'] }),
  cliStatus: async () => ({ available: true, detail: 'binary ok' }),
  ...overrides,
});

describe('preset catalog (acceptance 1, 5)', () => {
  it('contains the 8 spec presets with the specified connection facts', () => {
    expect(PRESETS.map((p) => p.id)).toEqual([
      'codex', 'claude-code', 'gemini-aistudio', 'openai', 'deepseek', 'anthropic', 'ollama', 'lmstudio',
    ]);
    const byId = Object.fromEntries(PRESETS.map((p) => [p.id, p]));
    expect(byId['codex'].transport).toBe('codex-cli');
    expect(byId['claude-code'].transport).toBe('claude-code');
    expect(byId['gemini-aistudio']).toMatchObject({ transport: 'gemini-api', api_key_env: 'GOOGLE_API_KEY' });
    expect(byId['gemini-aistudio'].base_url).toBeUndefined();
    expect(byId['openai']).toMatchObject({ base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY' });
    expect(byId['deepseek']).toMatchObject({ base_url: 'https://api.deepseek.com/v1', api_key_env: 'DEEPSEEK_API_KEY' });
    expect(byId['anthropic']).toMatchObject({ base_url: 'https://api.anthropic.com/v1', api_key_env: 'ANTHROPIC_API_KEY' });
    expect(byId['ollama']).toMatchObject({ base_url: 'http://localhost:11434/v1', local: true });
    expect(byId['lmstudio']).toMatchObject({ base_url: 'http://localhost:1234/v1', local: true });
  });

  it('passes its own integrity validation', () => {
    expect(() => validatePresets()).not.toThrow();
  });

  it.each([
    ['duplicate id', [{ id: 'x', name: 'x', transport: 'mock' }, { id: 'x', name: 'y', transport: 'mock' }]],
    ['bad id grammar', [{ id: 'bad/name', name: 'x', transport: 'mock' }]],
    ['unsupported transport', [{ id: 'x', name: 'x', transport: 'carrier-pigeon' }]],
    ['gemini with base_url', [{ id: 'x', name: 'x', transport: 'gemini-api', base_url: 'https://x.invalid' }]],
    ['bad env name', [{ id: 'x', name: 'x', transport: 'mock', api_key_env: 'lower_case' }]],
    ['http non-local', [{ id: 'x', name: 'x', transport: 'openai-compatible', base_url: 'http://api.example.com/v1' }]],
    ['local with env', [{ id: 'x', name: 'x', transport: 'mock', local: true, api_key_env: 'X_KEY' }]],
  ])('integrity validation rejects: %s', (_label, presets) => {
    expect(() => validatePresets(presets as never)).toThrow();
  });

  it('presets --json has a stable shape and needs no config', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runPresetsCommand({ json: true });
    const parsed = JSON.parse(log.mock.calls.map((c) => c.join(' ')).join('\n'));
    expect(parsed).toHaveLength(8);
    expect(parsed.find((p: { id: string }) => p.id === 'openai')).toMatchObject({
      transport: 'openai-compatible', base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY', auth: '${OPENAI_API_KEY}',
    });
    expect(parsed.find((p: { id: string }) => p.id === 'codex').auth).toBe('subscription login');
    expect(parsed.find((p: { id: string }) => p.id === 'ollama').auth).toBe('local (no auth)');
  });
});

describe('instantiation (acceptance 2, 3, 4)', () => {
  it('instantiates every preset into a valid config with the right credential form', async () => {
    for (const preset of PRESETS) {
      const p = tempConfig();
      const before = readFileSync(p, 'utf-8');
      await runModelsCommand({ config: p, preset: preset.id });
      const raw = readRawConfig(p);
      const entry = rawParticipant(raw.raw, preset.id)!;
      expect(entry, preset.id).toBeDefined();
      expect(entry.transport).toBe(preset.transport);
      if (preset.api_key_env) expect(entry.api_key).toBe('${' + preset.api_key_env + '}');
      else if (preset.local) expect(entry.api_key).toBe(LOCAL_PLACEHOLDER_KEY);
      else expect(entry.api_key).toBeUndefined();
      expect(entry.model).toBeUndefined(); // presets never pick a model
      expect(() => loadConfig(p)).not.toThrow();
      // untouched prefix (everything before participants' new entry) keeps prior content
      expect(readFileSync(p, 'utf-8')).toContain(before.split('\n')[2]); // m1 line intact
    }
  });

  it('never persists the sentinel env value, whether the env var is set or unset', async () => {
    const SENTINEL = 'sk-sentinel-do-not-persist';
    const savedEnv = process.env.OPENAI_API_KEY;
    try {
      process.env.OPENAI_API_KEY = SENTINEL;
      const p1 = tempConfig();
      await runModelsCommand({ config: p1, preset: 'openai' });
      expect(readFileSync(p1, 'utf-8')).toContain('${OPENAI_API_KEY}');
      expect(readFileSync(p1, 'utf-8')).not.toContain(SENTINEL);
      // a subsequent models save on that source must not leak it either
      vi.spyOn(console, 'log').mockImplementation(() => {});
      await runModelsCommand({ config: p1, models: 'openai/gpt-6.1-sol' }, { listers: stubListers() });
      expect(readFileSync(p1, 'utf-8')).not.toContain(SENTINEL);

      delete process.env.OPENAI_API_KEY;
      const p2 = tempConfig();
      await runModelsCommand({ config: p2, preset: 'openai' });
      expect(readFileSync(p2, 'utf-8')).toContain('${OPENAI_API_KEY}');
    } finally {
      if (savedEnv === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedEnv;
    }
  });

  it('refuses duplicates, supports --as, validates the name grammar, lists ids for unknown presets', async () => {
    const p = tempConfig();
    await runModelsCommand({ config: p, preset: 'openai' });
    const afterFirst = readFileSync(p, 'utf-8');
    await expect(runModelsCommand({ config: p, preset: 'openai' })).rejects.toThrow(/already exists/);
    expect(readFileSync(p, 'utf-8')).toBe(afterFirst);

    await runModelsCommand({ config: p, preset: 'openai', as: 'openai-2' });
    expect(rawParticipant(readRawConfig(p).raw, 'openai-2')).toBeDefined();

    await expect(runModelsCommand({ config: p, preset: 'openai', as: 'bad/name' })).rejects.toThrow(/Invalid participant id/);
    await expect(runModelsCommand({ config: p, preset: 'nope' })).rejects.toThrow(/Unknown preset "nope"\..*codex/);
  });

  it('planInstantiation is pure and strict', () => {
    const rawFile = readRawConfig(tempConfig());
    const plan = planInstantiation(rawFile, 'deepseek');
    expect(plan.id).toBe('deepseek');
    expect(plan.entry).toEqual({ transport: 'openai-compatible', base_url: 'https://api.deepseek.com/v1', api_key: '${DEEPSEEK_API_KEY}' });
    expect(presetEntry(findPreset('gemini-aistudio')!)).toEqual({ transport: 'gemini-api', api_key: '${GOOGLE_API_KEY}' });
    expect(presetEntry(findPreset('codex')!)).toEqual({ transport: 'codex-cli' });
  });

  it('missing config file errors toward witan init; an invalid existing config fails without writes', async () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'witan-presets-')), 'nope.yaml');
    await expect(runModelsCommand({ config: missing, preset: 'openai' })).rejects.toThrow(/witan init/);

    const bad = tempConfig([
      'version: 1',
      'participants:',
      '  m1: { transport: mock }',
      'roles: { deliberators: [ghost], decider: ghost, summarizer: ghost, verifier: ghost }',
      '',
    ].join('\n'));
    const before = readFileSync(bad, 'utf-8');
    await expect(runModelsCommand({ config: bad, preset: 'openai' })).rejects.toThrow();
    expect(readFileSync(bad, 'utf-8')).toBe(before);
  });
});

describe('downstream behavior (acceptance 5, 6, 7)', () => {
  it('local preset discovery failure is a graceful error status', async () => {
    const p = tempConfig([
      'version: 1',
      'participants:',
      '  ollama: { transport: openai-compatible, base_url: http://localhost:11434/v1, api_key: local }',
      'roles: { deliberators: [ollama], decider: ollama, summarizer: ollama, verifier: ollama }',
      '',
    ].join('\n'));
    const cfg = loadConfig(p);
    const results = await discoverAll(cfg, stubListers({
      openaiCompatible: async () => ({ status: 'error', detail: 'connect ECONNREFUSED 127.0.0.1:11434' }),
    }));
    expect(results[0].status).toBe('error');
    expect(results[0].detail).toContain('ECONNREFUSED');
  });

  it('a preset-generated source discovers identically to a hand-written one', async () => {
    const pA = tempConfig();
    await runModelsCommand({ config: pA, preset: 'openai', as: 'relay' });
    const pB = tempConfig([
      'version: 1',
      'participants:',
      '  m1: { transport: mock }',
      '  relay: { transport: openai-compatible, base_url: https://api.openai.com/v1, api_key: "${OPENAI_API_KEY}" }',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ].join('\n'));
    const listers = stubListers();
    const a = (await discoverAll(loadConfig(pA), listers)).find((r) => r.source === 'relay');
    const b = (await discoverAll(loadConfig(pB), listers)).find((r) => r.source === 'relay');
    expect(a).toEqual(b);
  });

  it('CLI preset sources save as candidates but cannot be activated', async () => {
    const p = tempConfig();
    await runModelsCommand({ config: p, preset: 'codex' });
    const before = readFileSync(p, 'utf-8');
    await expect(runModelsCommand({ config: p, models: 'codex/gpt-6.1-sol', activate: true }, { listers: stubListers() }))
      .rejects.toThrow(/Activation refused/);
    expect(readFileSync(p, 'utf-8')).toBe(before);

    const cfg = loadConfig(p);
    const discoveries = await discoverAll(cfg, stubListers());
    const rawFile = readRawConfig(p);
    const plan = buildSave(rawFile, discoveries, [{ source: 'codex', model: 'gpt-6.1-sol' }], false, cfg);
    expect(plan.savedIds).toEqual(['codex-gpt-6.1-sol']);
  });
});

describe('mode exclusivity (acceptance 8)', () => {
  it('rejects flag combinations and orphan --as', async () => {
    const p = tempConfig();
    await expect(runModelsCommand({ config: p, preset: 'openai', models: 'a/b' })).rejects.toThrow(/cannot be combined/);
    await expect(runModelsCommand({ config: p, preset: 'openai', activate: true })).rejects.toThrow(/cannot be combined/);
    await expect(runModelsCommand({ config: p, preset: 'openai', interactive: true })).rejects.toThrow(/cannot be combined/);
    await expect(runModelsCommand({ config: p, as: 'orphan' })).rejects.toThrow(/--as requires --preset/);
  });

  it('preset mode performs zero lister calls', async () => {
    const counts = { openai: 0, gemini: 0, cli: 0 };
    const counting: TransportListers = {
      openaiCompatible: async () => { counts.openai++; return { status: 'ok', models: [] }; },
      gemini: async () => { counts.gemini++; return { status: 'ok', models: [] }; },
      cliStatus: async () => { counts.cli++; return { available: true }; },
    };
    const p = tempConfig();
    await runModelsCommand({ config: p, preset: 'deepseek' }, { listers: counting });
    expect(counts).toEqual({ openai: 0, gemini: 0, cli: 0 });
    expect(rawParticipant(readRawConfig(p).raw, 'deepseek')).toBeDefined();
  });
});
