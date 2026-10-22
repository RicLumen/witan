import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { JobManager } from './mcp/jobs.js';
import { InputFrameParser, MAX_INPUT_FRAME_BYTES } from './mcp/server.js';
import { discoverAll } from './models/discovery.js';
import { parseSelections } from './models/command.js';
import { editConfigText, writeConfigAtomic } from './config/edit.js';
import { DEFAULT_CONFIG, type WitanConfig } from './config/types.js';
import { withConsensusProviders } from './consensus/provider-lifecycle.js';
import { deliberateV2 } from './consensus/protocol.js';
import { MockProvider } from './providers/mock.js';
import { resolveParticipants, withProviderScope } from './providers/factory.js';

const uuid = /^witan-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const config = (): WitanConfig => ({
  ...structuredClone(DEFAULT_CONFIG),
  participants: { a: { transport: 'mock' }, b: { transport: 'mock' } },
  roles: { deliberators: ['a', 'b'], decider: 'a', summarizer: 'a', verifier: 'a' },
});

describe('deep review batch 4', () => {
  it('creates distinct full UUIDs accepted by status validation', async () => {
    const manager = new JobManager(() => { throw new Error('test: no model work'); });
    try {
      const a = manager.start({ question: 'first' });
      const b = manager.start({ question: 'second' });
      expect(a.id).toMatch(uuid);
      expect(b.id).toMatch(uuid);
      expect(a.id).not.toBe(b.id);
      expect(JobManager.validateStatusArgs({ job_id: a.id })).toBe(a.id);
      expect(manager.get(a.id)).toBe(a);
      expect(manager.get(b.id)).toBe(b);
    } finally { await manager.shutdown(); }
  });

  it.each([null, 42, 'bad', []])('isolates malformed participant %j from valid sources', async (bad) => {
    const cfg = config();
    cfg.participants = { bad, ...cfg.participants } as unknown as WitanConfig['participants'];
    const result = await discoverAll(cfg);
    expect(result[0]).toMatchObject({ source: 'bad', status: 'error', models: [] });
    expect(result[0].detail).toContain('Invalid participant');
    expect(result.slice(1).map((r) => [r.source, r.status, r.models[0].model]))
      .toEqual([['a', 'ok', 'mock'], ['b', 'ok', 'mock']]);
  });

  it('clears an oversized chunked frame, reports an error, and recovers at the delimiter', () => {
    const frames: string[] = [];
    const errors = vi.fn();
    const parser = new InputFrameParser((line) => frames.push(line), errors);
    const chunk = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 16; i++) parser.push(chunk);
    expect(parser.bufferedBytes).toBe(MAX_INPUT_FRAME_BYTES);
    parser.push('x');
    expect(errors).toHaveBeenCalledOnce();
    expect(errors).toHaveBeenCalledWith({
      jsonrpc: '2.0', id: null,
      error: { code: -32700, message: `Input frame exceeds ${MAX_INPUT_FRAME_BYTES} bytes` },
    });
    expect(parser.bufferedBytes).toBe(0);
    parser.push('discard this tail\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    expect(frames.map((line) => JSON.parse(line))).toEqual([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    expect(parser.bufferedBytes).toBe(0);
  });

  it('counts UTF-8 bytes rather than characters', () => {
    const errors = vi.fn();
    const parser = new InputFrameParser(() => {}, errors);
    parser.push('é'.repeat(MAX_INPUT_FRAME_BYTES / 2));
    parser.push('é');
    expect(errors).toHaveBeenCalledOnce();
    expect(errors).toHaveBeenCalledWith({
      jsonrpc: '2.0', id: null,
      error: { code: -32700, message: `Input frame exceeds ${MAX_INPUT_FRAME_BYTES} bytes` },
    });
    expect(parser.bufferedBytes).toBe(0);
  });

  it.each(['unavailable', 'budget', 'factory failure'])('disposes v2 providers on %s exits through the standalone helper', async (path) => {
    const cfg = config();
    if (path === 'budget') cfg.consensus_v2 = { budget_cap_tokens: 1 };
    const disposed: ReturnType<typeof vi.fn>[] = [];
    const result = await withConsensusProviders(() => deliberateV2('test', cfg, {
      createProvider: (id) => {
        if (path === 'factory failure' && id === 'b') throw new Error('factory failed');
        const dispose = vi.fn(async () => {});
        disposed.push(dispose);
        return Object.assign(new MockProvider(id, { available: path !== 'unavailable' }), { dispose });
      },
    }));
    expect(result.status).toBe('blocked');
    expect(disposed.length).toBe(path === 'factory failure' ? 1 : 2);
    for (const dispose of disposed) expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(['budget', 'phase1', 'nested phase1'])('disposes every v2 provider exactly once on a direct %s exit', async (path) => {
    const cfg = config();
    cfg.consensus_v2 = { budget_cap_tokens: path === 'budget' ? 1 : 10_000_000 };
    const providers: (MockProvider & { dispose: ReturnType<typeof vi.fn> })[] = [];
    const run = () => deliberateV2('test', cfg, {
      createProvider: (id) => {
        const provider = Object.assign(new MockProvider(id, ['invalid proposal']), {
          dispose: vi.fn(async () => {}),
        });
        providers.push(provider);
        return provider;
      },
    });
    const result = await (path === 'nested phase1' ? withProviderScope(run) : run());
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') throw new Error('Expected blocked result');
    expect(result.block_reason).toBe(path === 'budget' ? 'budget_exhausted' : 'provider_failure');
    expect(result.phases).toContainEqual(expect.objectContaining({
      phase: path === 'budget' ? 'admission' : 'phase1', status: 'failed',
    }));
    expect(providers).toHaveLength(2);
    for (const provider of providers) {
      expect(provider.dispose).toHaveBeenCalledOnce();
      expect(provider.calls.length).toBe(path === 'budget' ? 0 : 1);
    }
  });

  it('records sync and async disposal failures without replacing the v2 result', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failures = [new Error('sync dispose failed'), new Error('async dispose failed')];
    const disposers = [
      vi.fn(() => { throw failures[0]; }),
      vi.fn(async () => { throw failures[1]; }),
    ];
    const cfg = config();
    cfg.consensus_v2 = { budget_cap_tokens: 1 };
    try {
      const result = await deliberateV2('test', cfg, {
        createProvider: (id) => Object.assign(new MockProvider(id), { dispose: disposers[id === 'a' ? 0 : 1] }),
      });
      expect(result).toMatchObject({ status: 'blocked', block_reason: 'budget_exhausted', callsMade: 0 });
      for (const dispose of disposers) expect(dispose).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledOnce();
      expect(log.mock.calls[0][0]).toBeInstanceOf(AggregateError);
      expect(log.mock.calls[0][0].errors).toEqual(failures);
    } finally { log.mockRestore(); }
  });

  it('preserves a thrown run error when disposal also fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const runError = new Error('run failed');
    const dispose = vi.fn(async () => { throw new Error('dispose failed'); });
    try {
      await expect(withConsensusProviders(async () => {
        await resolveParticipants(['a'], config().participants, (id) => Object.assign(new MockProvider(id), { dispose }));
        throw runError;
      })).rejects.toBe(runError);
      expect(dispose).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledOnce();
    } finally { log.mockRestore(); }
  });

  it.each(['foo,bar', 'a[b]{c}', ' spaces ', 'a"b\\c', 'line\nbreak'])('round-trips flow-map value %j through atomic writing', (value) => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-batch4-'));
    const file = join(dir, 'config.yaml');
    try {
      for (const existing of ['', ', model: old']) {
        const original = `version: 1\nparticipants:\n  a: { transport: mock${existing} }\nroles: { deliberators: [a], decider: a, summarizer: a, verifier: a }\n`;
        writeFileSync(file, original);
        const edited = editConfigText(original, { patchParticipants: { a: { model: value } } });
        writeConfigAtomic(file, edited, original);
        expect(parse(readFileSync(file, 'utf8')).participants.a).toEqual({ transport: 'mock', model: value });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['a/b@high@junk', 'a/b@@high', 'a/b@', '@@@', 'a/b@high@'])('rejects malformed selection %s explicitly', (selector) => {
    expect(() => parseSelections(selector)).toThrow(`Invalid selection "${selector}"`);
  });

  it('preserves valid qualified selections', () => {
    expect(parseSelections('a/b,a/c@high')).toEqual([
      { source: 'a', model: 'b', effort: undefined },
      { source: 'a', model: 'c', effort: 'high' },
    ]);
  });
});
