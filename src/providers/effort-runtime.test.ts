/**
 * Reasoning-effort runtime encoding, slice 1 (spec:
 * docs/protocols/reasoning-effort-runtime.md).
 *
 * Verification is by CAPTURED request, never by "compiles" or by
 * trusting an intermediate object: spawn argv for the CLI transport,
 * the final HTTP body for the API transport.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createProvider, getEffortDiagnostic, resolveParticipants } from './factory.js';
import { CodexCliProvider, tomlBasicString } from './cli/codex.js';
import { loadConfig, originalReasoningEffort } from '../config/loader.js';
import { GoogleGenerativeAI } from '@google/generative-ai';
import type { AIProvider } from './types.js';

const disposables: AIProvider[] = [];
afterEach(async () => {
  await Promise.allSettled(disposables.splice(0).map((p) => p.dispose?.()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('runtime resolution + factory binding (diagnostics)', () => {
  it('ok: catalog value resolves and binds', () => {
    const p = createProvider('a', { transport: 'codex-cli', model: 'gpt-6.1-sol', reasoning_effort: 'xhigh' });
    disposables.push(p);
    expect(getEffortDiagnostic(p)).toEqual({
      participant: 'a', transport: 'codex-cli', model: 'gpt-6.1-sol',
      requested: 'xhigh', effective: 'xhigh', state: 'ok',
    });
  });

  it('invalid: requested is preserved, effective is null (parameter omitted)', () => {
    const p = createProvider('a', { transport: 'codex-cli', model: 'gpt-6.1-sol', reasoning_effort: 'bogus' });
    disposables.push(p);
    expect(getEffortDiagnostic(p)).toMatchObject({ requested: 'bogus', effective: null, state: 'invalid' });
  });

  it('unverified: catalog-external model keeps the value for sending', () => {
    const p = createProvider('a', { transport: 'codex-cli', model: 'custom-x', reasoning_effort: 'xhigh' });
    disposables.push(p);
    expect(getEffortDiagnostic(p)).toMatchObject({ requested: 'xhigh', effective: 'xhigh', state: 'unverified' });
  });

  it('unset: nothing configured, nothing recorded as requested', () => {
    const p = createProvider('a', { transport: 'codex-cli', model: 'gpt-6.1-sol' });
    disposables.push(p);
    expect(getEffortDiagnostic(p)).toMatchObject({ requested: null, effective: null, state: 'unset' });
  });

  it('codex without a model: model stays null (externally defaulted), value unverified', () => {
    const p = createProvider('a', { transport: 'codex-cli', reasoning_effort: 'high' });
    disposables.push(p);
    expect(getEffortDiagnostic(p)).toMatchObject({ model: null, requested: 'high', effective: 'high', state: 'unverified' });
  });

  it('canonical example 1: gemini default model is filled BEFORE resolution (ultra -> invalid)', () => {
    const p = createProvider('g', { transport: 'gemini-api', api_key: 'k', reasoning_effort: 'ultra' });
    disposables.push(p);
    expect(getEffortDiagnostic(p)).toEqual({
      participant: 'g', transport: 'gemini-api', model: 'gemini-3.8-flash',
      requested: 'ultra', effective: null, state: 'invalid',
    });
  });

  it('openai-compatible: ultra is a native catalog value (ok)', () => {
    const p = createProvider('o', { transport: 'openai-compatible', model: 'gpt-6.1-sol', api_key: 'k', reasoning_effort: 'ultra' });
    disposables.push(p);
    expect(getEffortDiagnostic(p)).toMatchObject({ requested: 'ultra', effective: 'ultra', state: 'ok' });
  });

  it('production mock:mock catalog stays verified-empty; mock behavior unchanged', async () => {
    const p = createProvider('m', { transport: 'mock', reasoning_effort: 'high' });
    disposables.push(p);
    expect(getEffortDiagnostic(p)).toMatchObject({ model: 'mock', requested: 'high', effective: null, state: 'invalid' });
    await expect(p.chat([{ role: 'user', content: 'hi' }])).resolves.toBe('mock reply');
  });

  it('diagnostics are frozen snapshots: mutation cannot desync them from the bound request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-frozen-'));
    const fake = join(dir, 'fake-codex.mjs');
    writeFileSync(fake, FAKE_CODEX);
    chmodSync(fake, 0o755);
    const argvFile = join(dir, 'argv.json');
    vi.stubEnv('CODEX_BIN', fake);
    vi.stubEnv('WITAN_FAKE_ARGV', argvFile);
    const p = createProvider('c', { transport: 'codex-cli', model: 'gpt-6.1-sol', reasoning_effort: 'xhigh' });
    disposables.push(p);
    const diag = getEffortDiagnostic(p)!;
    expect(Object.isFrozen(diag)).toBe(true);
    expect(() => { (diag as { effective: string | null }).effective = 'low'; }).toThrow(TypeError);
    expect(getEffortDiagnostic(p)!.effective).toBe('xhigh');
    // The actually-sent request still carries the originally bound value.
    await p.chat([{ role: 'user', content: 'hi' }]);
    const args = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
    expect(args[args.indexOf('-c') + 1]).toBe('model_reasoning_effort="xhigh"');
  });
});

describe('loader sidecar: original request survives load-time stripping', () => {
  function writeConfig(lines: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-rt-'));
    const path = join(dir, 'config.yaml');
    writeFileSync(path, lines.join('\n'));
    return path;
  }

  it('canonical example 2: explicit-model invalid does NOT degrade to unset at runtime', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const path = writeConfig([
      'version: 1',
      'participants:',
      "  m1: { transport: openai-compatible, model: gpt-6.1-sol, api_key: '', reasoning_effort: bogus }",
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ]);
    const cfg = loadConfig(path);
    expect(cfg.participants.m1.reasoning_effort).toBeUndefined(); // stripped from effective config
    const [resolved] = await resolveParticipants(['m1'], cfg.participants);
    disposables.push(resolved.provider);
    expect(getEffortDiagnostic(resolved.provider)).toMatchObject({
      requested: 'bogus', effective: null, state: 'invalid',
    });
  });

  it('canonical example 2 (joint): load -> resolve -> SAME instance generates without the field', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const chatBodies: Record<string, unknown>[] = [];
    const server = createServer((req, res) => {
      if (req.method === 'GET') { res.writeHead(404); res.end('{}'); return; }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        chatBodies.push(JSON.parse(raw));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'x', object: 'chat.completion', created: 0, model: 'gpt-6.1-sol',
          choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const path = writeConfig([
        'version: 1',
        'participants:',
        `  m1: { transport: openai-compatible, model: gpt-6.1-sol, api_key: 'test-key', base_url: 'http://127.0.0.1:${port}/v1', reasoning_effort: bogus }`,
        'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
        '',
      ]);
      const cfg = loadConfig(path);
      const [resolved] = await resolveParticipants(['m1'], cfg.participants);
      disposables.push(resolved.provider);
      expect(resolved.status.available).toBe(true); // soft probe: /models 404 still admits
      expect(getEffortDiagnostic(resolved.provider)).toMatchObject({
        requested: 'bogus', effective: null, state: 'invalid',
      });
      await expect(resolved.provider.chat([{ role: 'user', content: 'hi' }])).resolves.toBe('hello');
      expect(chatBodies).toHaveLength(1);
      expect('reasoning_effort' in chatBodies[0]).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('canonical example 1 (joint): load -> runtime resolution -> generation request carries no thinking config', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const path = writeConfig([
      'version: 1',
      'participants:',
      "  g: { transport: gemini-api, api_key: 'test-key', reasoning_effort: ultra }",
      'roles: { deliberators: [g], decider: g, summarizer: g, verifier: g }',
      '',
    ]);
    const cfg = loadConfig(path);
    // The exact construction resolveParticipants performs internally
    // (resolveParticipants itself would also run gemini's real-network
    // availability probe, which is orthogonal to effort resolution).
    const provider = createProvider('g', cfg.participants.g, originalReasoningEffort(cfg.participants, 'g'));
    disposables.push(provider);
    expect(getEffortDiagnostic(provider)).toEqual({
      participant: 'g', transport: 'gemini-api', model: 'gemini-3.8-flash',
      requested: 'ultra', effective: null, state: 'invalid',
    });
    // Capture at the request-construction boundary (the gemini
    // transport hardcodes the official endpoint and rejects base_url,
    // so this SDK seam is where slice 2's thinkingConfig will land):
    // the invalid value must produce NO thinking configuration at all.
    const modelParams: unknown[] = [];
    const chatParams: unknown[] = [];
    vi.spyOn(GoogleGenerativeAI.prototype, 'getGenerativeModel').mockImplementation((params) => {
      modelParams.push(params);
      return {
        startChat: (p: unknown) => {
          chatParams.push(p);
          return { sendMessage: async () => ({ response: { text: () => 'hello' } }) };
        },
      } as unknown as ReturnType<GoogleGenerativeAI['getGenerativeModel']>;
    });
    await expect(provider.chat([{ role: 'user', content: 'hi' }])).resolves.toBe('hello');
    expect(modelParams).toHaveLength(1);
    const serialized = JSON.stringify([modelParams, chatParams]);
    expect(serialized).not.toContain('thinking');
    expect(serialized).not.toContain('ultra');
  });

  it('a valid value flows from YAML to an ok diagnostic', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-rt-'));
    const fake = join(dir, 'fake-codex.mjs');
    writeFileSync(fake, FAKE_CODEX);
    chmodSync(fake, 0o755);
    vi.stubEnv('CODEX_BIN', fake);
    vi.stubEnv('WITAN_FAKE_ARGV', join(dir, 'argv.json'));
    const path = writeConfig([
      'version: 1',
      'participants:',
      '  g: { transport: codex-cli, model: gpt-6.1-sol, reasoning_effort: xhigh }',
      'roles: { deliberators: [g], decider: g, summarizer: g, verifier: g }',
      '',
    ]);
    const cfg = loadConfig(path);
    const [resolved] = await resolveParticipants(['g'], cfg.participants);
    disposables.push(resolved.provider);
    expect(getEffortDiagnostic(resolved.provider)).toMatchObject({ requested: 'xhigh', effective: 'xhigh', state: 'ok' });
  });
});

const FAKE_CODEX = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
writeFileSync(process.env.WITAN_FAKE_ARGV, JSON.stringify(argv));
if (argv[0] === '--version') { console.log('fake-codex 1.0'); process.exit(0); }
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'fake reply' } }));
});
`;

describe('codex-cli encoding (spawn argv capture)', () => {
  function setup(effort?: string, model = 'gpt-6.1-sol') {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-codex-'));
    const fake = join(dir, 'fake-codex.mjs');
    writeFileSync(fake, FAKE_CODEX);
    chmodSync(fake, 0o755);
    const argvFile = join(dir, 'argv.json');
    vi.stubEnv('WITAN_FAKE_ARGV', argvFile);
    const provider = new CodexCliProvider({ name: 'c', binary: fake, model, effectiveReasoningEffort: effort });
    disposables.push(provider);
    return { provider, argv: () => JSON.parse(readFileSync(argvFile, 'utf8')) as string[] };
  }

  it('chat argv carries -c with one TOML-escaped config argument', async () => {
    const { provider, argv } = setup('xhigh');
    await expect(provider.chat([{ role: 'user', content: 'hi' }])).resolves.toBe('fake reply');
    const args = argv();
    const i = args.indexOf('-c');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe('model_reasoning_effort="xhigh"');
    expect(args.filter((a) => a === '-c')).toHaveLength(1);
  });

  it('the availability probe (--version) never carries the effort', async () => {
    const { provider, argv } = setup('xhigh');
    const status = await provider.checkAvailability();
    expect(status.available).toBe(true);
    expect(argv()).toEqual(['--version']);
  });

  it('unset effort: no -c in argv at all', async () => {
    const { provider, argv } = setup(undefined);
    await provider.chat([{ role: 'user', content: 'hi' }]);
    expect(argv()).not.toContain('-c');
  });

  it('special characters in a native value are escaped as data, not syntax', async () => {
    const weird = 'we"ird\\va\nlue';
    const { provider, argv } = setup(weird, 'custom-model');
    await provider.chat([{ role: 'user', content: 'hi' }]);
    const args = argv();
    expect(args[args.indexOf('-c') + 1]).toBe('model_reasoning_effort="we\\"ird\\\\va\\nlue"');
  });

  it('tomlBasicString escapes quotes, backslashes and control characters', () => {
    expect(tomlBasicString('')).toBe('""');
    expect(tomlBasicString('a"b')).toBe('"a\\"b"');
    expect(tomlBasicString('a\\b')).toBe('"a\\\\b"');
    expect(tomlBasicString('ab')).toBe('"a\\u0007b"');
    expect(tomlBasicString('a\tb')).toBe('"a\\tb"');
  });
});

describe('openai-compatible encoding (final HTTP body capture)', () => {
  let server: Server;
  let bodies: Record<string, unknown>[] = [];
  let baseURL = '';

  async function startServer() {
    bodies = [];
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'x', object: 'chat.completion', created: 0, model: 'gpt-6.1-sol',
          choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeParticipant(id: string, effort?: string) {
    const p = createProvider(id, {
      transport: 'openai-compatible', model: 'gpt-6.1-sol', api_key: 'test-key',
      base_url: baseURL, ...(effort !== undefined ? { reasoning_effort: effort } : {}),
    });
    disposables.push(p);
    return p;
  }

  it('sends max and ultra verbatim (never downgraded to fit the SDK union)', async () => {
    await startServer();
    await makeParticipant('a', 'max').chat([{ role: 'user', content: 'hi' }]);
    await makeParticipant('b', 'ultra').chat([{ role: 'user', content: 'hi' }]);
    expect(bodies[0].reasoning_effort).toBe('max');
    expect(bodies[1].reasoning_effort).toBe('ultra');
  });

  it('omits the field entirely when unset or invalid', async () => {
    await startServer();
    await makeParticipant('a').chat([{ role: 'user', content: 'hi' }]);
    await makeParticipant('b', 'bogus').chat([{ role: 'user', content: 'hi' }]);
    expect('reasoning_effort' in bodies[0]).toBe(false);
    expect('reasoning_effort' in bodies[1]).toBe(false);
  });

  it('two participants on the same model keep their own values (no cross-talk); repeated calls stay bound', async () => {
    await startServer();
    const hi = makeParticipant('hi', 'high');
    const lo = makeParticipant('lo', 'low');
    await hi.chat([{ role: 'user', content: '1' }]);
    await lo.chat([{ role: 'user', content: '2' }]);
    await hi.chat([{ role: 'user', content: '3' }]);
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['high', 'low', 'high']);
  });
});
