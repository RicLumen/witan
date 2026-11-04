/**
 * Gateway participants are host-wired transports. doctor and tune must
 * use the same gateway factory as deliberate, and a participant whose
 * auth is missing or invalid degrades to no_auth instead of aborting
 * the run. Quorum rules are unchanged: the run continues when others
 * can fill the seats, and fails closed when they cannot.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore } from './auth/credential-store.js';
import type { WitanConfig } from './config/types.js';
import { ResumeRefusedError, type Checkpoint } from './deliberation/checkpoint.js';
import { deliberate } from './deliberation/protocol.js';
import { gatewayCreateProvider } from './gateway/create-provider.js';
import { deliberateV2 } from './consensus/protocol.js';
import { MockProvider } from './providers/mock.js';
import { createProvider, resolveParticipants } from './providers/factory.js';
import { runTuneCommand } from './tuning/cli.js';

const summaryJson = () =>
  `总结文本\n\`\`\`json\n${JSON.stringify({ conclusion: '总结结论', candidates: [] })}\n\`\`\``;
const verifyJson = () =>
  `核验意见\n\`\`\`json\n${JSON.stringify({ passed: true, issues: [], corrected_summary: '' })}\n\`\`\``;
const decideJson = () =>
  `决断\n\`\`\`json\n${JSON.stringify({ conclusion: '做 X', confidence: 'high', dissent: [], approved_actions: [] })}\n\`\`\``;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'witan-gw-'));
  dirs.push(dir);
  return dir;
}

async function withAuthDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.WITAN_AUTH_DIR;
  process.env.WITAN_AUTH_DIR = join(dir, 'auth');
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.WITAN_AUTH_DIR;
    else process.env.WITAN_AUTH_DIR = prev;
  }
}

function chatBody(content: string): string {
  return JSON.stringify({
    id: 'chatcmpl-1',
    model: 'served',
    choices: [{ message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  });
}

async function withUpstream(replies: string[]) {
  const hits: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits.push(Buffer.concat(chunks).toString('utf8'));
      const content = replies[hits.length - 1] ?? 'unexpected';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(chatBody(content));
    });
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('upstream failed to bind');
  const close = () => new Promise<void>((resolvePromise, reject) => server.close((err) => (err ? reject(err) : resolvePromise())));
  return { hits, port: address.port, close };
}

function gatewayConfig(port: number, auth: WitanConfig['auth'], authRef: string | null = 'gw-auth'): WitanConfig {
  return {
    version: 1,
    participants: {
      alice: { transport: 'mock' },
      gw: { transport: 'gateway', connection: 'gw', model: 'm' },
    },
    roles: { deliberators: ['alice', 'gw'], decider: 'alice', summarizer: 'alice', verifier: 'alice' },
    deliberation: { max_rounds: 1 },
    connections: {
      gw: {
        endpoint: `http://127.0.0.1:${port}`,
        wire_protocol: 'chat',
        route_profile: 'openai-chat-v1',
        ...(authRef === null ? {} : { auth_ref: authRef }),
      },
    },
    auth,
  };
}

const missingCredential = {
  'gw-auth': { mode: 'credential' as const, scheme: 'bearer', credential_ref: { store: 'witan' as const, id: 'missing' } },
};

describe('gateway auth degrades one participant', () => {
  it('reports no_auth for missing, unknown, and undeclared auth without throwing', async () => {
    const dir = tempDir();
    const { hits, port, close } = await withUpstream([]);
    try {
      await withAuthDir(dir, async () => {
        const cases: Array<{ label: string; config: WitanConfig; detail: RegExp }> = [
          {
            label: 'missing credential',
            config: gatewayConfig(port, missingCredential),
            detail: /auth state invalid \(missing-ref\)/,
          },
          {
            label: 'unknown mode',
            config: gatewayConfig(port, { 'gw-auth': { mode: 'unknown' } }),
            detail: /auth state unknown/,
          },
          {
            label: 'no auth_ref',
            config: gatewayConfig(port, {}, null),
            detail: /auth state unknown/,
          },
        ];
        for (const c of cases) {
          const create = gatewayCreateProvider(c.config);
          expect(create, c.label).toBeTypeOf('function');
          const provider = create!('gw', c.config.participants.gw);
          expect(provider.toolPolicy).toBe('disabled');
          await expect(provider.checkAvailability(), c.label).resolves.toMatchObject({ available: false, reason: 'no_auth' });
          await expect(provider.chat([{ role: 'user', content: 'hi' }]), c.label).rejects.toThrow(c.detail);
          const resolved = await resolveParticipants(['gw', 'alice'], c.config.participants, create, { requireRestrictedRead: true });
          const gw = resolved.find((r) => r.id === 'gw')!;
          const alice = resolved.find((r) => r.id === 'alice')!;
          expect(gw.status, c.label).toMatchObject({ available: false, reason: 'no_auth' });
          expect(gw.status.detail, c.label).toMatch(c.detail);
          expect(alice.status.available, c.label).toBe(true);
        }
        expect(hits).toEqual([]);
      });
    } finally {
      await close();
    }
  });

  it('still rejects a gateway participant with no host context, and a non-chat wire with valid auth', async () => {
    expect(() => createProvider('gw', { transport: 'gateway', connection: 'gw', model: 'm' })).toThrow(/gateway context/);
    const dir = tempDir();
    await withAuthDir(dir, async () => {
      const config: WitanConfig = {
        version: 1,
        participants: { gw: { transport: 'gateway', connection: 'rx', model: 'm' } },
        roles: { deliberators: ['gw'], decider: 'gw', summarizer: 'gw', verifier: 'gw' },
        connections: {
          rx: { endpoint: 'http://127.0.0.1:9', wire_protocol: 'responses', route_profile: 'codex-responses-v1', auth_ref: 'rx-auth' },
        },
        auth: { 'rx-auth': { mode: 'none' } },
      };
      const create = gatewayCreateProvider(config)!;
      expect(() => create('gw', config.participants.gw)).toThrow(/only the chat wire protocol/);
      // Missing auth on a non-chat connection is still this participant's
      // outage. A wire-protocol throw here would abort the whole run.
      const missing: WitanConfig = {
        ...config,
        auth: { 'rx-auth': { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: 'missing' } } },
      };
      const resolved = await resolveParticipants(['gw'], missing.participants, gatewayCreateProvider(missing));
      expect(resolved[0].status).toMatchObject({ available: false, reason: 'no_auth' });
    });
  });

  it('continues the run when a sibling can fill the seats, and fails closed when none can', async () => {
    const dir = tempDir();
    const { hits, port, close } = await withUpstream([
      'round from alice',
      summaryJson(),
      verifyJson(),
      decideJson(),
    ]);
    try {
      await withAuthDir(dir, async () => {
        const config = gatewayConfig(port, {
          'open-auth': { mode: 'none' },
          ...missingCredential,
        });
        config.connections = {
          open: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'open-auth' },
          gw: config.connections!.gw,
        };
        config.participants = {
          alice: { transport: 'gateway', connection: 'open', model: 'm' },
          gw: { transport: 'gateway', connection: 'gw', model: 'm' },
        };
        const continued = await deliberate('topic', config, { createProvider: gatewayCreateProvider(config) });
        expect(continued.status).toBe('completed');
        expect(continued.participants).toEqual(['alice']);
        expect(continued.degraded).toEqual([
          expect.objectContaining({ id: 'gw', reason: 'no_auth' }),
        ]);
        expect(hits).toHaveLength(4);

        const alone = gatewayConfig(port, missingCredential);
        alone.roles = { deliberators: ['gw'], decider: 'gw', summarizer: 'gw', verifier: 'gw' };
        alone.participants = { gw: alone.participants.gw };
        const blocked = await deliberate('topic', alone, { createProvider: gatewayCreateProvider(alone) });
        expect(blocked.status).toBe('blocked');
        expect(blocked.degraded).toEqual([
          expect.objectContaining({ id: 'gw', reason: 'no_auth' }),
        ]);
        expect(hits).toHaveLength(4);

        const v2 = await deliberateV2('topic', alone, { createProvider: gatewayCreateProvider(alone) });
        expect(v2.status).toBe('blocked');
        if (v2.status === 'blocked') expect(v2.block_reason).toBe('provider_failure');
        expect(v2.conclusion).not.toMatch(/Unexpected error/);
        expect(v2.degraded).toEqual([
          expect.objectContaining({ id: 'gw', reason: 'no_auth' }),
        ]);
        expect(v2.callsMade).toBe(0);
        expect(hits).toHaveLength(4);
      });
    } finally {
      await close();
    }
  });

  it('refuses resume before any call when the frozen gateway credential is gone', async () => {
    const dir = tempDir();
    const { hits, port, close } = await withUpstream(['should not be called']);
    try {
      const mockConfig: WitanConfig = {
        version: 1,
        participants: { alice: { transport: 'mock' } },
        roles: { deliberators: ['alice'], decider: 'alice', summarizer: 'alice', verifier: 'alice' },
        deliberation: { max_rounds: 1 },
      };
      const checkpoints: Checkpoint[] = [];
      await deliberate('Q', mockConfig, {
        createProvider: () => new MockProvider('alice', { replies: ['round', summaryJson(), verifyJson(), decideJson()] }),
        checkpointJobId: 'job-1',
        onCheckpoint: (cp) => checkpoints.push(JSON.parse(JSON.stringify(cp)) as Checkpoint),
      });
      const round1 = checkpoints.find((cp) => cp.phase === 'round:1');
      expect(round1).toBeDefined();
      const frozen = round1!.frozen_roster.participants.find((p) => p.id === 'alice')!;
      frozen.transport = 'gateway';
      frozen.model = 'm';
      frozen.connection = 'gw';
      frozen.connection_binding = {
        name: 'gw',
        endpoint: `http://127.0.0.1:${port}`,
        wireProtocol: 'chat',
        routeProfile: 'openai-chat-v1',
        scheme: 'bearer',
        credentialId: 'missing',
      };
      const resumeConfig: WitanConfig = {
        version: 1,
        participants: { alice: { transport: 'gateway', connection: 'gw', model: 'm' } },
        roles: mockConfig.roles,
        deliberation: { max_rounds: 1 },
        connections: {
          gw: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
        },
        auth: missingCredential,
      };
      await withAuthDir(dir, async () => {
        await expect(deliberate('Q', resumeConfig, {
          createProvider: gatewayCreateProvider(resumeConfig),
          resumeFrom: round1,
          checkpointJobId: 'job-1',
        })).rejects.toThrow(ResumeRefusedError);
      });
      expect(hits).toEqual([]);
    } finally {
      await close();
    }
  });

  it('treats an unreadable credential file as no_auth and keeps resume refused', async () => {
    const dir = tempDir();
    const { hits, port, close } = await withUpstream(['should not be called']);
    try {
      const mockConfig: WitanConfig = {
        version: 1,
        participants: { alice: { transport: 'mock' } },
        roles: { deliberators: ['alice'], decider: 'alice', summarizer: 'alice', verifier: 'alice' },
        deliberation: { max_rounds: 1 },
      };
      const checkpoints: Checkpoint[] = [];
      await deliberate('Q', mockConfig, {
        createProvider: () => new MockProvider('alice', { replies: ['round', summaryJson(), verifyJson(), decideJson()] }),
        checkpointJobId: 'job-1',
        onCheckpoint: (cp) => checkpoints.push(JSON.parse(JSON.stringify(cp)) as Checkpoint),
      });
      const round1 = checkpoints.find((cp) => cp.phase === 'round:1')!;
      const frozen = round1.frozen_roster.participants.find((p) => p.id === 'alice')!;
      frozen.transport = 'gateway';
      frozen.model = 'm';
      frozen.connection = 'gw';
      frozen.connection_binding = {
        name: 'gw',
        endpoint: `http://127.0.0.1:${port}`,
        wireProtocol: 'chat',
        routeProfile: 'openai-chat-v1',
        scheme: 'bearer',
        credentialId: 'bad',
      };
      const resumeConfig: WitanConfig = {
        version: 1,
        participants: { alice: { transport: 'gateway', connection: 'gw', model: 'm' } },
        roles: mockConfig.roles,
        deliberation: { max_rounds: 1 },
        connections: {
          gw: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'gw-auth' },
        },
        auth: { 'gw-auth': { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: 'bad' } } },
      };
      await withAuthDir(dir, async () => {
        const create = gatewayCreateProvider(resumeConfig)!;
        const file = join(process.env.WITAN_AUTH_DIR!, 'credentials', 'bad.json');
        mkdirSync(join(process.env.WITAN_AUTH_DIR!, 'credentials'), { recursive: true });
        expect(() => create('alice', { transport: 'gateway', connection: 'missing', model: 'm' })).toThrow(/not declared/);
        expect(() => create('alice', { transport: 'gateway', model: 'm' })).toThrow(/requires a "connection"/);
        for (const write of [
          () => { writeFileSync(file, '{"schemaVersion":1}\n', { mode: 0o600 }); chmodSync(file, 0o644); },
          () => { writeFileSync(file, '{'); chmodSync(file, 0o600); },
        ]) {
          write();
          await expect(deliberate('Q', resumeConfig, {
            createProvider: create,
            resumeFrom: round1,
            checkpointJobId: 'job-1',
          })).rejects.toThrow(ResumeRefusedError);
          const fresh = await deliberate('Q', resumeConfig, { createProvider: create });
          expect(fresh.status).toBe('blocked');
          expect(fresh.degraded).toEqual([expect.objectContaining({ id: 'alice', reason: 'no_auth' })]);
        }
      });
      expect(hits).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe('doctor and tune with gateway participants', () => {
  function writeConfig(dir: string, doc: unknown): string {
    const path = join(dir, 'config.yaml');
    writeFileSync(path, doc as string);
    return path;
  }

  function doctor(configPath: string, authDir: string) {
    return spawnSync(process.execPath, ['--import', 'tsx', resolve('src/cli.ts'), 'doctor', '-c', configPath], {
      cwd: resolve('.'),
      env: { ...process.env, WITAN_AUTH_DIR: authDir },
      encoding: 'utf8',
    });
  }

  const yaml = (auth: string, endpoint = 'http://127.0.0.1:9') => `version: 1
participants:
  gw:
    transport: gateway
    connection: local
    model: m
  alice:
    transport: mock
connections:
  local:
    endpoint: ${endpoint}
    wire_protocol: chat
    route_profile: openai-chat-v1
    auth_ref: local-auth
auth:
${auth}
`;

  async function listenOnce(): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('doctor probe server failed to bind');
    return {
      port: address.port,
      close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
    };
  }

  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('doctor dead port failed to bind');
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
  }

  it('reports an explicit no-auth gateway as available and a missing credential as no_auth', async () => {
    const dir = tempDir();
    const up = await listenOnce();
    try {
      const open = doctor(
        writeConfig(dir, yaml('  local-auth:\n    mode: none\n', `http://127.0.0.1:${up.port}`)),
        join(dir, 'auth-open'),
      );
      expect(open.status, open.stderr).toBe(0);
      expect(open.stdout).toMatch(/OK\s+gw \(gateway\/m\)/);
      expect(open.stdout).toMatch(/OK\s+alice \(mock\/mock\)/);
    } finally {
      await up.close();
    }

    const missing = doctor(writeConfig(dir, yaml(`  local-auth:
    mode: credential
    scheme: bearer
    credential_ref:
      store: witan
      id: missing
`)), join(dir, 'auth-missing'));
    expect(missing.status, missing.stderr).toBe(0);
    expect(missing.stdout).toMatch(/FAIL gw \(gateway\/m\)/);
    expect(missing.stdout).toMatch(/not admissible \(auth state invalid \(missing-ref\)\)/);
    expect(missing.stdout).toMatch(/OK\s+alice \(mock\/mock\)/);
    expect(missing.stderr).not.toMatch(/gateway context/);
    expect(missing.stdout).not.toMatch(/local-unreachable/);
    expect(missing.stdout).not.toMatch(/upstream_error/);
  });

  it('prints the stored reauth reason next to the credential state', async () => {
    const dir = tempDir();
    const authDir = join(dir, 'auth-reauth');
    const accessToken = 'doctor-access-secret';
    const refreshToken = 'doctor-refresh-secret';
    const store = new CredentialStore(authDir);
    const { ref } = store.create('openai-siwc', {
      kind: 'oauth',
      accessToken,
      refreshToken,
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    await store.withExclusive(ref, async (tx) => {
      tx.record.state = 'reauth-required';
      tx.record.reauthReason = 'refresh_outcome_unknown';
      await tx.commit();
    });
    const result = doctor(writeConfig(dir, yaml(`  local-auth:
    mode: credential
    scheme: bearer
    credential_ref:
      store: witan
      id: ${ref.id}
`)), authDir);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/FAIL gw \(gateway\/m\)/);
    expect(result.stdout).toMatch(/credential state reauth-required \(refresh_outcome_unknown\)/);
    expect(result.stdout).not.toContain(accessToken);
    expect(result.stdout).not.toContain(refreshToken);
    expect(result.stderr).not.toContain(accessToken);
    expect(result.stderr).not.toContain(refreshToken);
  });

  it('labels a refused local gateway connection local-unreachable and does not crash', async () => {
    const dir = tempDir();
    const port = await closedPort();
    const refused = doctor(
      writeConfig(dir, yaml('  local-auth:\n    mode: none\n', `http://127.0.0.1:${port}`)),
      join(dir, 'missing-home', 'auth'),
    );
    expect(refused.status, refused.stderr).toBe(0);
    expect(refused.stderr).not.toMatch(/ENOENT/);
    expect(refused.stdout).toMatch(/FAIL gw \(gateway\/m\)/);
    expect(refused.stdout).toMatch(/local-unreachable/);
    expect(refused.stdout).toMatch(/local service unreachable/);
    expect(refused.stdout).not.toMatch(/OK\s+gw/);
    expect(refused.stdout).not.toMatch(/upstream_error/);
    expect(refused.stdout).toMatch(/OK\s+alice \(mock\/mock\)/);

    const bare = `version: 1
participants:
  magpie:
    transport: gateway
    connection: magpie
  alice:
    transport: mock
connections:
  magpie:
    endpoint: http://127.0.0.1:${port}
    wire_protocol: chat
    route_profile: openai-chat-v1
    auth_ref: magpie
auth:
  magpie:
    mode: none
roles:
  deliberators: [alice]
  decider: alice
  summarizer: alice
  verifier: alice
`;
    const skipped = doctor(writeConfig(dir, bare), join(dir, 'auth-skip'));
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(skipped.stdout).toMatch(/FAIL magpie \(gateway\/no model\)/);
    expect(skipped.stdout).toMatch(/local-unreachable/);
    expect(skipped.stdout).not.toMatch(/SKIP magpie/);
    expect(skipped.stdout).not.toMatch(/upstream_error/);
  });

  it('tunes a usable gateway participant and records a missing credential as blocked, not an error', async () => {
    const dir = tempDir();
    const { hits, port, close } = await withUpstream([
      'round from gw',
      summaryJson(),
      verifyJson(),
      decideJson(),
    ]);
    try {
      await withAuthDir(dir, async () => {
        const prevState = process.env.WITAN_STATE_DIR;
        const prevVolatile = process.env.WITAN_STATE_VOLATILE;
        process.env.WITAN_STATE_DIR = join(dir, 'state');
        delete process.env.WITAN_STATE_VOLATILE;
        try {
          const tasksPath = join(dir, 'tasks.json');
          const gridPath = join(dir, 'grid.json');
          writeFileSync(tasksPath, JSON.stringify([{ id: 't1', topic: 'q?', mustContain: ['做 X'] }]));
          writeFileSync(gridPath, JSON.stringify({ maxRounds: [1], efforts: [null] }));
          const usable: WitanConfig = {
            version: 1,
            participants: { gw: { transport: 'gateway', connection: 'local', model: 'm' } },
            roles: { deliberators: ['gw'], decider: 'gw', summarizer: 'gw', verifier: 'gw' },
            deliberation: { max_rounds: 1 },
            connections: {
              local: { endpoint: `http://127.0.0.1:${port}`, wire_protocol: 'chat', route_profile: 'openai-chat-v1', auth_ref: 'local-auth' },
            },
            auth: { 'local-auth': { mode: 'none' } },
          };
          const usableReport = await runTuneCommand({
            tasksPath, gridPath, outDir: join(dir, 'usable'), baseConfig: usable, confirm: async () => true,
          });
          const usableJson = JSON.parse(readFileSync(usableReport.jsonPath, 'utf8')) as {
            cells: { rows: { status: string; error?: string }[] }[];
          };
          expect(usableJson.cells[0].rows[0].status).toBe('completed');
          expect(usableJson.cells[0].rows[0].error).toBeUndefined();
          expect(hits.length).toBeGreaterThan(0);

          const missing: WitanConfig = {
            ...usable,
            auth: { 'local-auth': { mode: 'credential', scheme: 'bearer', credential_ref: { store: 'witan', id: 'missing' } } },
          };
          const before = hits.length;
          const missingReport = await runTuneCommand({
            tasksPath, gridPath, outDir: join(dir, 'missing'), baseConfig: missing, confirm: async () => true,
          });
          const missingJson = JSON.parse(readFileSync(missingReport.jsonPath, 'utf8')) as {
            cells: { rows: { status: string; error?: string }[] }[];
          };
          expect(missingJson.cells[0].rows[0].status).toBe('blocked');
          expect(missingJson.cells[0].rows[0].error).toBeUndefined();
          expect(hits).toHaveLength(before);

          const authDir = join(dir, 'declined-auth');
          const prev = process.env.WITAN_AUTH_DIR;
          process.env.WITAN_AUTH_DIR = authDir;
          try {
            await expect(runTuneCommand({
              outDir: join(dir, 'declined'),
              baseConfig: usable,
              confirm: async () => false,
            })).rejects.toThrow('aborted');
          } finally {
            if (prev === undefined) delete process.env.WITAN_AUTH_DIR;
            else process.env.WITAN_AUTH_DIR = prev;
          }
          const { existsSync } = await import('node:fs');
          expect(existsSync(authDir)).toBe(false);
        } finally {
          if (prevState === undefined) delete process.env.WITAN_STATE_DIR;
          else process.env.WITAN_STATE_DIR = prevState;
          if (prevVolatile === undefined) delete process.env.WITAN_STATE_VOLATILE;
          else process.env.WITAN_STATE_VOLATILE = prevVolatile;
        }
      });
    } finally {
      await close();
    }
  });
});
