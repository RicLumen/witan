/**
 * UAA-L18: a connection carries endpoint, wire, auth_ref, quota_pool,
 * capability, and visibility. restricted_read keeps sandbox directories
 * only. Legacy files still load into that one shape.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { planInstantiation } from '../models/presets.js';
import { loadConfig, validateConfig } from './loader.js';
import type { WitanConfig } from './types.js';

function roles(id: string): string {
  return `roles: { deliberators: [${id}], decider: ${id}, summarizer: ${id}, verifier: ${id} }`;
}

function loadYaml(body: string): WitanConfig {
  const dir = mkdtempSync(join(tmpdir(), 'witan-uaa-l18-'));
  const path = join(dir, 'config.yaml');
  writeFileSync(path, body);
  const cfg = loadConfig(path);
  validateConfig(cfg);
  return cfg;
}

describe('UAA-L18 connection shape', () => {
  it('legacy mixed restricted_read splits proxy from sandbox dirs (UAA-L18)', () => {
    const cfg = loadYaml([
      'version: 1',
      'participants:',
      '  claude:',
      '    transport: claude-code',
      '    restricted_read:',
      '      proxy_url: http://127.0.0.1:8080',
      '      proxy_env_var: ANTHROPIC_BASE_URL',
      '      home_dir: /home/user',
      '      cover_dirs: [/repo]',
      '      keep_dirs: [/home/user/.npm-global]',
      roles('claude'),
      '',
    ].join('\n'));
    expect(cfg.participants.claude.restricted_read).toEqual({
      home_dir: '/home/user',
      cover_dirs: ['/repo'],
      keep_dirs: ['/home/user/.npm-global'],
    });
    expect(cfg.participants.claude.restricted_read).not.toHaveProperty('proxy_url');
    expect(cfg.participants.claude.restricted_read).not.toHaveProperty('proxy_env_var');
    expect(cfg.participants.claude.connection).toBe('proxy-claude');
    expect(cfg.connections?.['proxy-claude']).toMatchObject({
      endpoint: 'http://127.0.0.1:8080',
      wire_protocol: 'anthropic',
      route_profile: 'anthropic-messages-v1',
      auth_ref: 'proxy-claude',
      proxy_env_var: 'ANTHROPIC_BASE_URL',
      visibility: 'gateway',
      capability: { generation: 'none', tools: 'none' },
      quota_pool: { pool_state: 'unknown' },
    });
    expect(cfg.auth?.['proxy-claude']).toEqual({ mode: 'none' });
    expect(() => validateConfig(cfg)).not.toThrow();
  });

  it('legacy participant quota still loads and is not moved onto a connection (UAA-L18)', () => {
    const cfg = loadYaml([
      'version: 1',
      'participants:',
      '  a: { transport: mock, quota_group: acct, quota: { rpm: 10, billing_type: subscription, pool_state: declared, window: weekly } }',
      roles('a'),
      '',
    ].join('\n'));
    expect(cfg.participants.a.quota).toEqual({
      rpm: 10, billing_type: 'subscription', pool_state: 'declared', window: 'weekly',
    });
    expect(cfg.participants.a.connection).toBeUndefined();
    expect(cfg.connections).toBeUndefined();
  });

  it('legacy openai-compatible magpie config still loads under validateConfig (UAA-L18)', () => {
    const cfg = loadYaml([
      'version: 1',
      'participants:',
      '  magpie: { transport: openai-compatible, base_url: "http://127.0.0.1:3425/v1", api_key: local, model: codex/gpt-6.1-sol }',
      roles('magpie'),
      '',
    ].join('\n'));
    expect(cfg.participants.magpie).toMatchObject({
      transport: 'openai-compatible',
      base_url: 'http://127.0.0.1:3425/v1',
      api_key: 'local',
      model: 'codex/gpt-6.1-sol',
    });
    expect(cfg.connections).toBeUndefined();
  });

  it('a legacy connection gains capability and visibility and keeps an absent quota_pool (UAA-L18)', () => {
    const cfg = loadYaml([
      'version: 1',
      'participants:',
      '  g: { transport: gateway, connection: gw, model: m }',
      roles('g'),
      'connections:',
      '  gw: { endpoint: http://127.0.0.1:3425, wire_protocol: chat, route_profile: openai-chat-v1, auth_ref: gw }',
      'auth:',
      '  gw: { mode: none }',
      '',
    ].join('\n'));
    expect(cfg.connections?.gw).toMatchObject({
      endpoint: 'http://127.0.0.1:3425',
      wire_protocol: 'chat',
      auth_ref: 'gw',
      capability: { generation: 'chat', tools: 'none' },
      visibility: 'gateway',
    });
    expect(cfg.connections?.gw.quota_pool).toBeUndefined();
  });

  it('rejects quota_pool.pool_state verified and non-chat generation (UAA-L18)', () => {
    const verified = loadConfig(writeOnly([
      'version: 1',
      'participants:',
      '  g: { transport: gateway, connection: gw, model: m }',
      roles('g'),
      'connections:',
      '  gw:',
      '    endpoint: http://127.0.0.1:3425',
      '    wire_protocol: chat',
      '    route_profile: openai-chat-v1',
      '    auth_ref: gw',
      '    quota_pool: { pool_state: verified }',
      'auth: { gw: { mode: none } }',
      '',
    ].join('\n')));
    expect(() => validateConfig(verified)).toThrow(/UAA-L08/);
    expect(() => validateConfig(verified)).toThrow(/evidence binding/);

    const responses = loadConfig(writeOnly([
      'version: 1',
      'participants:',
      '  g: { transport: mock }',
      roles('g'),
      'connections:',
      '  gw:',
      '    endpoint: http://127.0.0.1:9',
      '    wire_protocol: responses',
      '    route_profile: codex-responses-v1',
      '    capability: { generation: chat, tools: none }',
      '',
    ].join('\n')));
    expect(() => validateConfig(responses)).toThrow(/UAA-L19/);
  });

  it('rejects a gateway connection labelled direct and a pool disagreement (UAA-L18)', () => {
    const direct = loadConfig(writeOnly([
      'version: 1',
      'participants:',
      '  g: { transport: gateway, connection: gw, model: m }',
      roles('g'),
      'connections:',
      '  gw: { endpoint: http://127.0.0.1:3425, wire_protocol: chat, route_profile: openai-chat-v1, auth_ref: gw, visibility: direct }',
      'auth: { gw: { mode: none } }',
      '',
    ].join('\n')));
    expect(() => validateConfig(direct)).toThrow(/visibility must be gateway/);

    const disagree = loadConfig(writeOnly([
      'version: 1',
      'participants:',
      '  g: { transport: gateway, connection: gw, model: m, quota: { pool_state: declared } }',
      roles('g'),
      'connections:',
      '  gw:',
      '    endpoint: http://127.0.0.1:3425',
      '    wire_protocol: chat',
      '    route_profile: openai-chat-v1',
      '    auth_ref: gw',
      '    quota_pool: { pool_state: unknown }',
      'auth: { gw: { mode: none } }',
      '',
    ].join('\n')));
    expect(() => validateConfig(disagree)).toThrow(/disagree on pool_state/);
  });

  it('magpie preset connection carries quota_pool unknown, chat capability, and gateway visibility (UAA-L18)', () => {
    const plan = planInstantiation({ path: 'unused', text: '', raw: { participants: {} } }, 'magpie');
    expect(plan.connections?.magpie).toEqual({
      endpoint: 'http://127.0.0.1:3425',
      wire_protocol: 'chat',
      route_profile: 'openai-chat-v1',
      auth_ref: 'magpie',
      quota_pool: { pool_state: 'unknown' },
      capability: { generation: 'chat', tools: 'none' },
      visibility: 'gateway',
    });
    expect(plan.entry).toEqual({ transport: 'gateway', connection: 'magpie' });
    expect(plan.auth?.magpie).toEqual({ mode: 'none' });
  });
});

function writeOnly(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'witan-uaa-l18-'));
  const path = join(dir, 'config.yaml');
  writeFileSync(path, body);
  return path;
}
