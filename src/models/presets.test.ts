import { afterEach, describe, expect, it, vi } from 'vitest';

// Interactive-picker tests drive the real readline path with scripted answers.
vi.mock('node:readline/promises', () => ({
  createInterface: () => {
    const answers = (globalThis as unknown as { __rlAnswers?: string[] }).__rlAnswers ?? [];
    return { question: async () => answers.shift() ?? '', close: () => {} };
  },
}));
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PRESETS, validatePresets, findPreset, presetEntry, planInstantiation, runPresetsCommand, authDeclarationForEndpoint, LOCAL_PLACEHOLDER_KEY,
} from './presets.js';
import { discoverAll, type TransportListers } from './discovery.js';
import { runModelsCommand } from './command.js';
import { readRawConfig, rawParticipant } from '../config/edit.js';
import { loadConfig, validateConfig } from '../config/loader.js';
import { parse as parseYaml } from 'yaml';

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
  gateway: async () => ({ status: 'ok', models: [] }),
  openaiResponses: async () => ({ status: 'ok', models: [] }),
  geminiGenerate: async () => ({ status: 'ok', models: [] }),
  ...overrides,
});

describe('preset catalog (acceptance 1, 5)', () => {
  it('contains the spec presets with the specified connection facts', () => {
    expect(PRESETS.map((p) => p.id)).toEqual([
      'codex', 'codex-responses', 'claude-code', 'gemini-aistudio', 'gemini-generate', 'openai', 'deepseek', 'anthropic', 'ollama', 'lmstudio', 'magpie',
    ]);
    const byId = Object.fromEntries(PRESETS.map((p) => [p.id, p]));
    expect(byId['codex'].transport).toBe('codex-cli');
    expect(byId['codex-responses'].transport).toBe('openai-responses');
    expect(byId['codex-responses'].connection).toEqual({
      endpoint: 'https://api.openai.com', wire_protocol: 'responses', route_profile: 'openai-responses-v1',
    });
    expect(byId['codex-responses'].api_key_env).toBeUndefined();
    expect(byId['codex-responses'].base_url).toBeUndefined();
    expect(byId['claude-code'].transport).toBe('claude-code');
    expect(byId['gemini-aistudio']).toMatchObject({ transport: 'gemini-api', api_key_env: 'GOOGLE_API_KEY' });
    expect(byId['gemini-aistudio'].base_url).toBeUndefined();
    expect(byId['gemini-generate'].transport).toBe('gemini-generate');
    expect(byId['gemini-generate'].connection).toEqual({
      endpoint: 'https://generativelanguage.googleapis.com', wire_protocol: 'gemini', route_profile: 'gemini-generate-content-v1',
    });
    expect(byId['gemini-generate'].api_key_env).toBeUndefined();
    expect(byId['gemini-generate'].base_url).toBeUndefined();
    expect(byId['openai']).toMatchObject({ base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY' });
    expect(byId['deepseek']).toMatchObject({ base_url: 'https://api.deepseek.com/v1', api_key_env: 'DEEPSEEK_API_KEY' });
    expect(byId['anthropic']).toMatchObject({ base_url: 'https://api.anthropic.com/v1', api_key_env: 'ANTHROPIC_API_KEY' });
    expect(byId['ollama']).toMatchObject({ base_url: 'http://localhost:11434/v1', local: true });
    expect(byId['lmstudio']).toMatchObject({ base_url: 'http://localhost:1234/v1', local: true });
    expect(byId['magpie'].transport).toBe('gateway');
    expect(byId['magpie'].connection).toEqual({
      endpoint: 'http://127.0.0.1:3425', wire_protocol: 'chat', route_profile: 'openai-chat-v1',
    });
    expect(byId['magpie'].base_url).toBeUndefined();
    expect(byId['magpie'].api_key_env).toBeUndefined();
    expect(byId['magpie'].local).toBeUndefined();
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

  it('an invalid catalog fails the presets command and preset instantiation before any output or config write', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    PRESETS.push({ id: 'bad/name', name: 'x', transport: 'mock' });
    const p = tempConfig();
    const before = readFileSync(p, 'utf-8');
    try {
      await expect(runPresetsCommand({ json: true })).rejects.toThrow(/does not match the participant-id grammar/);
      expect(log).not.toHaveBeenCalled();
      await expect(runModelsCommand({ config: p, preset: 'openai' })).rejects.toThrow(/does not match the participant-id grammar/);
      expect(readFileSync(p, 'utf-8')).toBe(before);
    } finally {
      PRESETS.pop();
    }
  });

  it('presets --json serializes the preset data model and needs no config', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runPresetsCommand({ json: true });
    const parsed = JSON.parse(log.mock.calls.map((c) => c.join(' ')).join('\n'));
    expect(parsed).toHaveLength(11);
    expect(parsed.find((p: { id: string }) => p.id === 'openai')).toEqual({
      id: 'openai', name: 'OpenAI API', transport: 'openai-compatible',
      base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY',
    });
    const codex = parsed.find((p: { id: string }) => p.id === 'codex');
    expect(codex).not.toHaveProperty('base_url');
    expect(codex).not.toHaveProperty('api_key_env');
    expect(codex).not.toHaveProperty('auth');
    expect(parsed.find((p: { id: string }) => p.id === 'ollama')).toMatchObject({ local: true });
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
      if (preset.connection && preset.transport === 'gateway') {
        expect(entry).toEqual({ transport: 'gateway', connection: preset.id });
        expect(entry.api_key).toBeUndefined();
        expect(raw.raw.connections).toMatchObject({
          [preset.id]: {
            endpoint: preset.connection.endpoint,
            wire_protocol: 'chat',
            route_profile: preset.connection.route_profile,
            auth_ref: preset.id,
          },
        });
        expect((raw.raw.auth as Record<string, unknown>)[preset.id]).toEqual({ mode: 'none' });
      } else if (preset.id === 'codex-responses') {
        expect(entry).toEqual({ transport: 'openai-responses', connection: 'codex-responses' });
        expect(entry.api_key).toBeUndefined();
        expect(entry.model).toBeUndefined();
        expect((raw.raw.connections as Record<string, unknown>)['codex-responses']).toEqual({
          endpoint: 'https://api.openai.com',
          wire_protocol: 'responses',
          route_profile: 'openai-responses-v1',
          auth_ref: 'codex-responses',
          quota_pool: { pool_state: 'unknown' },
          capability: { generation: 'responses', tools: 'none' },
          visibility: 'direct',
        });
        expect((raw.raw.auth as Record<string, unknown>)['codex-responses']).toEqual({ mode: 'unknown' });
        expect(readFileSync(p, 'utf-8')).not.toMatch(/api_key/);
        expect(readFileSync(p, 'utf-8')).not.toContain('receipt_source');
      } else if (preset.id === 'gemini-generate') {
        expect(entry).toEqual({ transport: 'gemini-generate', connection: 'gemini-generate' });
        expect(entry.api_key).toBeUndefined();
        expect(entry.model).toBeUndefined();
        expect((raw.raw.connections as Record<string, unknown>)['gemini-generate']).toEqual({
          endpoint: 'https://generativelanguage.googleapis.com',
          wire_protocol: 'gemini',
          route_profile: 'gemini-generate-content-v1',
          auth_ref: 'gemini-generate',
          quota_pool: { pool_state: 'unknown' },
          capability: { generation: 'gemini', tools: 'none' },
          visibility: 'direct',
        });
        expect((raw.raw.auth as Record<string, unknown>)['gemini-generate']).toEqual({ mode: 'unknown' });
        expect(readFileSync(p, 'utf-8')).not.toMatch(/api_key/);
        expect(readFileSync(p, 'utf-8')).not.toContain('receipt_source');
        expect(readFileSync(p, 'utf-8')).not.toContain('v1internal');
      } else if (preset.api_key_env) expect(entry.api_key).toBe('${' + preset.api_key_env + '}');
      else if (preset.local) expect(entry.api_key).toBe(LOCAL_PLACEHOLDER_KEY);
      else expect(entry.api_key).toBeUndefined();
      expect(entry.model).toBeUndefined(); // presets never pick a model
      expect(() => validateConfig(parseYaml(readFileSync(p, 'utf-8')))).not.toThrow();
      // Preservation: every original line survives, in order (subsequence).
      const resultLines = readFileSync(p, 'utf-8').split('\n');
      let cursor = 0;
      for (const line of before.split('\n')) {
        const idx = resultLines.indexOf(line, cursor);
        expect(idx, `line preserved: ${line}`).toBeGreaterThanOrEqual(0);
        cursor = idx + 1;
      }
    }
  });

  it('never persists the sentinel env value, whether the env var is set or unset', async () => {
    const SENTINEL = 'sk-sentinel-do-not-persist';
    const savedEnv = process.env.OPENAI_API_KEY;
    try {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      for (const set of [true, false]) {
        if (set) process.env.OPENAI_API_KEY = SENTINEL;
        else delete process.env.OPENAI_API_KEY;
        const p = tempConfig();
        await runModelsCommand({ config: p, preset: 'openai' });
        expect(readFileSync(p, 'utf-8')).toContain('${OPENAI_API_KEY}');
        expect(readFileSync(p, 'utf-8')).not.toContain(SENTINEL);
        // a subsequent models save on that source must not leak it either,
        // and the SAVED CANDIDATE must carry the reference, not the value
        await runModelsCommand({ config: p, models: 'openai/gpt-6.1-sol' }, { listers: stubListers() });
        expect(readFileSync(p, 'utf-8')).toContain('${OPENAI_API_KEY}');
        expect(readFileSync(p, 'utf-8')).not.toContain(SENTINEL);
        expect(rawParticipant(readRawConfig(p).raw, 'openai-gpt-6.1-sol')?.api_key).toBe('${OPENAI_API_KEY}');
      }
    } finally {
      if (savedEnv === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedEnv;
    }
  });

  it('instantiation --json reports { created, preset, participant }', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const p = tempConfig();
    await runModelsCommand({ config: p, preset: 'ollama', json: true });
    const parsed = JSON.parse(log.mock.calls.map((c) => c.join(' ')).join('\n'));
    expect(parsed).toEqual({
      created: 'ollama',
      preset: 'ollama',
      participant: { transport: 'openai-compatible', base_url: 'http://localhost:11434/v1', api_key: LOCAL_PLACEHOLDER_KEY },
    });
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

  it('a dangling role matching the new id does NOT get implicitly activated', async () => {
    // Roles reference "openai" / "gemini-2", which do not exist yet: the
    // config is invalid as it stands, and instantiation must refuse
    // rather than "repair" it into an activation.
    const dangling = (roleId: string) => [
      'version: 1',
      'participants:',
      '  m1: { transport: mock }',
      `roles: { deliberators: [${roleId}], decider: ${roleId}, summarizer: m1, verifier: m1 }`,
      '',
    ].join('\n');
    const p1 = tempConfig(dangling('openai'));
    const b1 = readFileSync(p1, 'utf-8');
    await expect(runModelsCommand({ config: p1, preset: 'openai' })).rejects.toThrow(/unknown participant/);
    expect(readFileSync(p1, 'utf-8')).toBe(b1);

    const p2 = tempConfig(dangling('gemini-2'));
    const b2 = readFileSync(p2, 'utf-8');
    await expect(runModelsCommand({ config: p2, preset: 'gemini-aistudio', as: 'gemini-2' })).rejects.toThrow(/unknown participant/);
    expect(readFileSync(p2, 'utf-8')).toBe(b2);
  });

  it('an unsupported config version is rejected by the pre-check', async () => {
    const p = tempConfig(BASE.replace('version: 1', 'version: 2'));
    const before = readFileSync(p, 'utf-8');
    await expect(runModelsCommand({ config: p, preset: 'openai' })).rejects.toThrow(/Unsupported config version: 2/);
    expect(readFileSync(p, 'utf-8')).toBe(before);
  });

  it('malformed YAML keeps its own diagnostics instead of the init message', async () => {
    const p = tempConfig('version: 1\nparticipants: [unclosed\n');
    const before = readFileSync(p, 'utf-8');
    const err = await runModelsCommand({ config: p, preset: 'openai' }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain('witan init');
    expect(readFileSync(p, 'utf-8')).toBe(before);
  });

  it('null or scalar entries still occupy their id', async () => {
    const p = tempConfig([
      'version: 1',
      'participants:',
      '  openai:',
      '  relay: just-a-scalar',
      '  m1: { transport: mock }',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ].join('\n'));
    const rawFile = readRawConfig(p);
    expect(() => planInstantiation(rawFile, 'openai')).toThrow(/already exists/);
    expect(() => planInstantiation(rawFile, 'deepseek', 'relay')).toThrow(/already exists/);
  });
});

describe('downstream behavior (acceptance 5, 6, 7)', () => {
  it('preset-generated local sources fail discovery gracefully (both local presets)', async () => {
    const p = tempConfig();
    await runModelsCommand({ config: p, preset: 'ollama' });
    await runModelsCommand({ config: p, preset: 'lmstudio' });
    const cfg = loadConfig(p);
    const results = await discoverAll(cfg, stubListers({
      openaiCompatible: async () => ({ status: 'error', detail: 'connect ECONNREFUSED 127.0.0.1' }),
    }));
    for (const id of ['ollama', 'lmstudio']) {
      const r = results.find((x) => x.source === id)!;
      expect(r.status, id).toBe('error');
      expect(r.detail).toContain('ECONNREFUSED');
    }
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

  it.each([
    ['codex', 'gpt-6.1-sol', 'codex-gpt-6.1-sol'],
    ['claude-code', 'claude-sonnet-5', 'claude-code-claude-sonnet-5'],
  ])('CLI preset %s: candidates persist on save, activation is refused', async (preset, model, candidateId) => {
    const p = tempConfig();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await runModelsCommand({ config: p, preset });
    // save (no activation) persists the candidate
    await runModelsCommand({ config: p, models: `${preset}/${model}` }, { listers: stubListers() });
    expect(rawParticipant(readRawConfig(p).raw, candidateId)).toBeDefined();
    // activation is refused and writes nothing
    const before = readFileSync(p, 'utf-8');
    await expect(runModelsCommand({ config: p, models: `${preset}/${model}`, activate: true }, { listers: stubListers() }))
      .rejects.toThrow(/Activation refused/);
    expect(readFileSync(p, 'utf-8')).toBe(before);
  });
});

describe('review R2 remainders', () => {
  it('instantiation output is byte-exact for a known input (golden)', async () => {
    const p = tempConfig();
    await runModelsCommand({ config: p, preset: 'gemini-aistudio' });
    expect(readFileSync(p, 'utf-8')).toBe([
      'version: 1',
      'participants:',
      '  m1: { transport: mock }',
      '  gemini-aistudio:',
      '    transport: gemini-api',
      '    api_key: ${GOOGLE_API_KEY}',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ].join('\n'));
  });

  it('a preset-generated local source fails through the REAL lister when unreachable', async () => {
    // A controlled loopback failure: bind an ephemeral port, then close
    // it, so connecting is a genuine ECONNREFUSED. (Port 1 would be
    // rejected by fetch as a "bad port" before any socket is attempted.)
    const { createServer } = await import('node:net');
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const deadPort = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const p = tempConfig();
    await runModelsCommand({ config: p, preset: 'ollama' });
    // point the generated source at the dead port: same generated entry,
    // but discovery now goes through the real HTTP lister, not a stub
    writeFileSync(p, readFileSync(p, 'utf-8').replace('localhost:11434', `127.0.0.1:${deadPort}`));
    const results = await discoverAll(loadConfig(p)); // no injected listers
    const r = results.find((x) => x.source === 'ollama')!;
    expect(r.status).toBe('error');
    expect(r.detail).toBeTruthy();
  }, 30000);

  it('interactive activation of a CLI preset candidate is refused without writes', async () => {
    const p = tempConfig();
    await runModelsCommand({ config: p, preset: 'codex' });
    const before = readFileSync(p, 'utf-8');
    // Compute the picker's numbering the same way the picker does, so the
    // scripted answer selects the codex model wherever it lands.
    const discoveries = await discoverAll(loadConfig(p), stubListers());
    const flat: string[] = [];
    for (const d of discoveries) for (const m of d.models) flat.push(`${d.source}/${m.model}`);
    const pick = flat.indexOf('codex/gpt-6.1-sol') + 1;
    expect(pick).toBeGreaterThan(0);
    const g = globalThis as unknown as { __rlAnswers?: string[] };
    g.__rlAnswers = [String(pick), '', 'y']; // select it, no effort override, yes activate
    const stdin = process.stdin as unknown as { isTTY?: boolean };
    const prevTTY = stdin.isTTY;
    stdin.isTTY = true;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(runModelsCommand({ config: p, interactive: true }, { listers: stubListers() }))
        .rejects.toThrow(/Activation refused/);
    } finally {
      stdin.isTTY = prevTTY;
      g.__rlAnswers = [];
    }
    expect(readFileSync(p, 'utf-8')).toBe(before);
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

  it('preset mode performs zero lister calls even with discoverable sources present', async () => {
    const counts = { openai: 0, gemini: 0, cli: 0 };
    const counting: TransportListers = {
      openaiCompatible: async () => { counts.openai++; return { status: 'ok', models: [] }; },
      gemini: async () => { counts.gemini++; return { status: 'ok', models: [] }; },
      cliStatus: async () => { counts.cli++; return { available: true }; },
      gateway: async () => ({ status: 'ok', models: [] }),
      openaiResponses: async () => ({ status: 'ok', models: [] }),
      geminiGenerate: async () => ({ status: 'ok', models: [] }),
    };
    // Seed sources that WOULD call every lister if discovery ran.
    const p = tempConfig([
      'version: 1',
      'participants:',
      '  m1: { transport: mock }',
      '  api1: { transport: openai-compatible, base_url: https://api.example.com/v1, api_key: "${EXAMPLE_API_KEY}" }',
      '  cli1: { transport: codex-cli }',
      '  gem1: { transport: gemini-api, api_key: "${GOOGLE_API_KEY}" }',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ].join('\n'));
    await runModelsCommand({ config: p, preset: 'deepseek' }, { listers: counting });
    expect(counts).toEqual({ openai: 0, gemini: 0, cli: 0 });
    expect(rawParticipant(readRawConfig(p).raw, 'deepseek')).toBeDefined();
  });

  it('an empty preset id is an unknown preset, not a crash', async () => {
    const p = tempConfig();
    await expect(runModelsCommand({ config: p, preset: '' })).rejects.toThrow(/Unknown preset ""/);
  });
});

describe('magpie connection preset (UAA-L11)', () => {
  it('preset magpie writes connections and a four-state auth_ref', async () => {
    const p = tempConfig();
    await runModelsCommand({ config: p, preset: 'magpie' });
    const raw = readRawConfig(p);
    // Falsifier: this fails when the preset stops emitting connections.
    expect(raw.raw.connections).toMatchObject({
      magpie: {
        endpoint: 'http://127.0.0.1:3425',
        wire_protocol: 'chat',
        route_profile: 'openai-chat-v1',
        auth_ref: 'magpie',
      },
    });
    expect(raw.raw.auth).toEqual({ magpie: { mode: 'none' } });
    expect(rawParticipant(raw.raw, 'magpie')).toEqual({ transport: 'gateway', connection: 'magpie' });
    const text = readFileSync(p, 'utf8');
    expect(text).not.toMatch(/api_key/);
    expect(text).not.toContain('receipt_source');
    expect(text).not.toContain('quota_group');
    expect(authDeclarationForEndpoint('http://127.0.0.1:3425')).toEqual({ mode: 'none' });
    expect(authDeclarationForEndpoint('http://192.168.1.20:3425')).toEqual({ mode: 'unknown' });
    const renamed = tempConfig();
    await runModelsCommand({ config: renamed, preset: 'magpie', as: 'office' });
    const office = readRawConfig(renamed);
    expect(office.raw.connections).toMatchObject({ office: { auth_ref: 'office', wire_protocol: 'chat' } });
    expect(rawParticipant(office.raw, 'office')).toEqual({ transport: 'gateway', connection: 'office' });
  });

  it('legacy openai-compatible magpie config still loads', () => {
    const p = tempConfig([
      'version: 1',
      'participants:',
      '  magpie: { transport: openai-compatible, base_url: "http://127.0.0.1:3425/v1", api_key: local, model: codex/gpt-6.1-sol }',
      'roles: { deliberators: [magpie], decider: magpie, summarizer: magpie, verifier: magpie }',
      '',
    ].join('\n'));
    const cfg = loadConfig(p);
    expect(cfg.participants.magpie).toMatchObject({
      transport: 'openai-compatible',
      base_url: 'http://127.0.0.1:3425/v1',
      api_key: 'local',
      model: 'codex/gpt-6.1-sol',
    });
    expect(cfg.connections).toBeUndefined();
  });

  it('magpie preset does not copy gateway secret files into config or command output', async () => {
    const sentinel = 'WITAN_MAGPIE_SECRET_SENTINEL_7c2e';
    const dir = mkdtempSync(join(tmpdir(), 'witan-magpie-secrets-'));
    for (const name of ['providers.json', 'logins.json', 'caller-keys.json', 'settings.json']) {
      writeFileSync(join(dir, name), JSON.stringify({ accessToken: sentinel, apiKey: sentinel }));
    }
    const p = join(dir, 'config.yaml');
    writeFileSync(p, BASE);
    const previous = process.env.MAGPIE_GATEWAY_KEY;
    process.env.MAGPIE_GATEWAY_KEY = sentinel;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runModelsCommand({ config: p, preset: 'magpie', json: true });
      await runModelsCommand({ config: p, json: true }, {
        listers: stubListers({ gateway: async () => ({ status: 'ok', models: ['astra'] }) }),
      });
    } finally {
      if (previous === undefined) delete process.env.MAGPIE_GATEWAY_KEY;
      else process.env.MAGPIE_GATEWAY_KEY = previous;
    }
    const written = readFileSync(p, 'utf8');
    const printed = log.mock.calls.flat().join('\n');
    expect(written).not.toContain(sentinel);
    expect(printed).not.toContain(sentinel);
    expect(written).toContain('connections:');
  });
});
