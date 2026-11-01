import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { WitanConfig } from '../../config/types.js';
import { formatMagpieQuotaView, magpieQuotaStatusLines, observeMagpieQuotas, parseMagpieQuotas } from './magpie-quota.js';

const SENTINEL = 'WITAN_MAGPIE_SECRET_SENTINEL_7c2e';

describe('magpie quota report', () => {
  it('magpie quota report shows reported windows and pool_state unknown', () => {
    const view = parseMagpieQuotas({
      object: 'list',
      data: [{
        provider: 'codex',
        name: 'Codex',
        user: 'ada@example.com',
        accessToken: SENTINEL,
        remaining: 999,
        windows: [{
          name: '5h',
          used: 12,
          resetsAt: '2026-11-02T00:00:00Z',
          unit: 'percent',
          limit: 100,
          balance: 3.5,
          remaining: 88,
          holds: { tokens: SENTINEL },
        }],
      }],
    });
    expect(view.pool_state).toBe('unknown');
    expect(view.reported_by).toBe('magpie');
    expect(view.pool_state).not.toBe('verified');
    expect(view.accounts).toEqual([{
      provider: 'codex',
      name: 'Codex',
      user: 'ada@example.com',
      windows: [{
        name: '5h',
        used: 12,
        resetsAt: '2026-11-02T00:00:00Z',
        unit: 'percent',
        limit: 100,
        balance: 3.5,
      }],
    }]);
    const text = formatMagpieQuotaView(view).join('\n');
    expect(text).toContain('magpie 所报');
    expect(text).toContain('池未知');
    expect(text).toContain('已用 12');
    expect(text).toContain('重置 2026-11-02T00:00:00Z');
    expect(text).toContain('单位 percent');
    expect(text).toContain('上限 100');
    expect(text).toContain('余额 3.5');
    expect(text).not.toContain('剩余');
    expect(text).not.toContain(SENTINEL);
    expect(text).not.toContain('999');
    expect(text).not.toContain('88');
    expect(JSON.stringify(view)).not.toContain(SENTINEL);
  });

  it('reads GET /v1/magpie/quotas?kept=1 and does not follow a hang into the call path', async () => {
    const seen: string[] = [];
    const ok = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} auth=${req.headers.authorization ?? ''}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [{ provider: 'codex', windows: [{ name: 'weekly', used: 1, unit: 'requests', resetsAt: '2026-11-08T00:00:00Z' }] }],
      }));
    });
    await new Promise<void>((resolve) => ok.listen(0, '127.0.0.1', resolve));
    const okAddr = ok.address();
    if (!okAddr || typeof okAddr === 'string') throw new Error('bind failed');
    const hung = createServer(() => { /* never answers */ });
    await new Promise<void>((resolve) => hung.listen(0, '127.0.0.1', resolve));
    const hungAddr = hung.address();
    if (!hungAddr || typeof hungAddr === 'string') throw new Error('bind failed');
    const config = (port: number): WitanConfig => ({
      version: 1,
      participants: { magpie: { transport: 'gateway', connection: 'magpie', model: 'astra' } },
      roles: { deliberators: ['magpie'], decider: 'magpie', summarizer: 'magpie', verifier: 'magpie' },
      connections: {
        magpie: {
          endpoint: `http://127.0.0.1:${port}`,
          wire_protocol: 'chat',
          route_profile: 'openai-chat-v1',
          auth_ref: 'magpie',
        },
      },
      auth: { magpie: { mode: 'none' } },
    });
    try {
      const view = await observeMagpieQuotas(`http://127.0.0.1:${okAddr.port}`);
      expect(view.pool_state).toBe('unknown');
      expect(view.accounts[0].windows[0]).toMatchObject({ name: 'weekly', used: 1, unit: 'requests' });
      expect(seen).toEqual([`GET /v1/magpie/quotas?kept=1 auth=`]);
      const started = Date.now();
      const lines = await magpieQuotaStatusLines(config(hungAddr.port), {
        timeoutMs: 200,
        bearerFor: () => { throw new Error('loopback must not read a credential'); },
      });
      expect(Date.now() - started).toBeLessThan(1500);
      const text = lines.join('\n');
      expect(text).toContain('未报');
      expect(text).toContain('池未知');
      expect(text).not.toMatch(/verified|已证实/);
    } finally {
      ok.closeAllConnections?.();
      hung.closeAllConnections?.();
      await new Promise<void>((resolve) => ok.close(() => resolve()));
      await new Promise<void>((resolve) => hung.close(() => resolve()));
    }
  });
});
