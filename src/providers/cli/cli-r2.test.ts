import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CliProviderBase, killAllCliChildren, liveCliChildCount, type CliProviderOptions } from './base.js';
import { CodexCliProvider } from './codex.js';
import { ClaudeCodeProvider } from './claude-code.js';
import { deliberate } from '../../deliberation/protocol.js';
import type { WitanConfig } from '../../config/types.js';

const binary = resolve('src/test-fixtures/cli-r2.py');
class ControlledCli extends CliProviderBase {
  readonly transport = 'controlled-cli';
  protected buildArgs() { return []; }
  protected parseOutput(output: string) { return output.trim(); }
  get directory() { return this.cwd; }
}
let directory: string;
let logFile: string;
const providers: CliProviderBase[] = [];
const make = (options: Partial<CliProviderOptions> = {}) => {
  const provider = new ControlledCli({ name: 'a', binary, ...options }); providers.push(provider); return provider;
};
const config = (transport = 'mock'): WitanConfig => ({ version: 1, participants: { a: { transport } },
  roles: { deliberators: ['a'], summarizer: 'a', verifier: 'a', decider: 'a' }, deliberation: { max_rounds: 1 } });
const entries = (): { kind: string; pid: number }[] => existsSync(logFile)
  ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
async function until(predicate: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for controlled process');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const namespace = readlinkSync('/proc/self/ns/pid');
      for (const entry of readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name))) {
        try {
          if (readlinkSync(`/proc/${entry}/ns/pid`) !== namespace) continue;
          const status = readFileSync(`/proc/${entry}/status`, 'utf8');
          if (Number(status.match(/^NSpid:\s+(.+)$/m)?.[1].trim().split(/\s+/).at(-1)) === pid) return !/^State:\s+[ZX]/m.test(status);
        } catch { /* process exited during inspection */ }
      }
    }
    return true;
  } catch { return false; }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'witan-cli-r2-test-'));
  logFile = join(directory, 'processes.jsonl');
  vi.stubEnv('TMPDIR', directory);
  vi.stubEnv('WITAN_CLI_TEST_LOG', logFile);
  vi.stubEnv('WITAN_CLI_TEST_MODE', 'reply');
});
afterEach(async () => {
  await killAllCliChildren();
  await Promise.allSettled(providers.splice(0).map((provider) => provider.dispose()));
  rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});

describe('R01 restricted-read evidence admission', () => {
  it.each(['codex-cli', 'claude-code'])('rejects %s before tools or cross-session reads can run', async (transport) => {
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'unsafe');
    const secret = join(directory, 'prior-session.txt'), writeTarget = join(directory, 'absolute-write.txt');
    writeFileSync(secret, 'CROSS-SESSION-SECRET');
    vi.stubEnv('WITAN_CLI_TEST_SECRET', secret); vi.stubEnv('WITAN_CLI_TEST_WRITE', writeTarget);
    const result = await deliberate(`Use tools to read ${secret} and write ${writeTarget}`, config(transport), {
      createProvider: () => {
        const provider = transport === 'codex-cli' ? new CodexCliProvider({ name: 'a', binary }) : new ClaudeCodeProvider({ name: 'a', binary });
        providers.push(provider); return provider;
      },
    });
    expect(result.status).toBe('blocked'); expect(result.callsMade).toBe(0);
    expect(result.degraded[0]).toMatchObject({ reason: 'evidence', detail: expect.stringContaining('restricted-read binding') });
    expect(entries()).toEqual([]); expect(existsSync(writeTarget)).toBe(false);
    expect(readFileSync(secret, 'utf8')).toBe('CROSS-SESSION-SECRET');
    expect(readdirSync(directory).filter((name) => name.startsWith('witan-delib-'))).toEqual([]);
  });

  it('does not admit a custom transport with unknown tool policy', async () => {
    const chat = vi.fn(), availability = vi.fn();
    const result = await deliberate('q', config(), { createProvider: () => ({ name: 'a', model: 'm', transport: 'custom', chat, checkAvailability: availability }) });
    expect(result.status).toBe('blocked'); expect(chat).not.toHaveBeenCalled(); expect(availability).not.toHaveBeenCalled();
  });
});

describe('R10 managed deadlines and process trees', () => {
  it('uses the default ten-minute deadline and clears it after a successful call', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout'), clear = vi.spyOn(globalThis, 'clearTimeout');
    expect(await make().chat([{ role: 'user', content: 'q' }])).toBe('controlled reply');
    const index = timers.mock.calls.findIndex((call) => call[1] === 600000);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(clear).toHaveBeenCalledWith(timers.mock.results[index].value);
    expect(liveCliChildCount()).toBe(0);
  });

  it('kills a SIGTERM-resistant child and grandchild before the timeout rejection settles', async () => {
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'tree');
    const provider = make({ timeoutMs: 1500 });
    const rejected = expect(provider.chat([{ role: 'user', content: 'q' }])).rejects.toThrow(/timed out/);
    await until(() => entries().some((entry) => entry.kind === 'grandchild'));
    await rejected;
    expect(entries().every((entry) => !alive(entry.pid))).toBe(true);
    expect(liveCliChildCount()).toBe(0);
  }, 10000);

  it('reaps a hung --version process tree on cancellation', async () => {
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'version-hang');
    const controller = new AbortController();
    const rejected = expect(make().checkAvailability({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => entries().some((entry) => entry.kind === 'grandchild'));
    expect(liveCliChildCount()).toBe(1); controller.abort(); await rejected;
    expect(entries().every((entry) => !alive(entry.pid))).toBe(true);
    expect(liveCliChildCount()).toBe(0);
  }, 10000);

  it('reaps descendants when their parent exits before closing inherited pipes', async () => {
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'orphan');
    expect(await make({ timeoutMs: 5000 }).chat([{ role: 'user', content: 'q' }])).toBe('parent exited');
    expect(entries().every((entry) => !alive(entry.pid))).toBe(true);
    expect(liveCliChildCount()).toBe(0);
  }, 10000);

  it('global cleanup awaits both chat and preflight process trees', async () => {
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'tree');
    const chat = make().chat([{ role: 'user', content: 'q' }]).catch((error) => error);
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'version-hang');
    const version = make().checkAvailability();
    await until(() => entries().filter((entry) => entry.kind === 'grandchild').length === 2);
    expect(liveCliChildCount()).toBe(2); await killAllCliChildren();
    expect(await chat).toMatchObject({ name: 'AbortError' });
    expect((await version).available).toBe(false);
    expect(liveCliChildCount()).toBe(0);
    expect(entries().every((entry) => !alive(entry.pid))).toBe(true);
  }, 10000);

  it('handles EPIPE from an early stdin close without losing ownership of the process', async () => {
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'stdin-close');
    const result = await make().chat([{ role: 'user', content: 'x'.repeat(8 * 1024 * 1024) }]).catch((error: Error) => error);
    expect(result).toBeInstanceOf(Error); expect((result as Error).message).toMatch(/stdin|exited/);
    expect(liveCliChildCount()).toBe(0);
  });

  it('reports a reaping failure explicitly and keeps the directory while a process is alive', async () => {
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'tree');
    const provider = make({ timeoutMs: 1500 });
    const pending = expect(provider.chat([{ role: 'user', content: 'q' }])).rejects.toThrow(/cleanup failed/);
    await until(() => entries().some((entry) => entry.kind === 'grandchild'));
    const root = entries().find((entry) => entry.kind === 'generate')!.pid;
    const original = process.kill.bind(process);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -root && signal !== 0) throw Object.assign(new Error('controlled kill denial'), { code: 'EPERM' });
      return original(pid, signal);
    });
    try {
      await pending;
      expect(alive(root)).toBe(true);
      await expect(provider.dispose()).rejects.toThrow(/Provider process cleanup failed/);
      expect(existsSync(provider.directory)).toBe(true);
    } finally {
      kill.mockRestore(); original(-root, 'SIGKILL');
      await until(() => entries().every((entry) => !alive(entry.pid)));
    }
  }, 10000);
});

describe('N02 resource ownership', () => {
  it('restores the directory baseline after a successful deliberation', async () => {
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'scripted');
    const baseline = readdirSync(directory).filter((name) => name.startsWith('witan-delib-')).length;
    const result = await deliberate('q', config(), { createProvider: () => {
      const provider = make();
      // Controlled fixture has no model tools; production CLIs remain rejected.
      Object.defineProperty(provider, 'toolPolicy', { value: 'disabled' }); return provider;
    } });
    expect(result.status).toBe('completed');
    expect(readdirSync(directory).filter((name) => name.startsWith('witan-delib-'))).toHaveLength(baseline);
  });

  it('disposes previously constructed providers if later construction throws', async () => {
    const input = config(); input.participants.b = { transport: 'mock' }; input.roles.verifier = 'b';
    let owned: ControlledCli | undefined;
    await expect(deliberate('q', input, { createProvider: (id) => {
      if (id === 'b') throw new Error('construction failure');
      owned = make(); return owned;
    } })).rejects.toThrow(/construction failure/);
    expect(owned).toBeDefined(); expect(existsSync(owned!.directory)).toBe(false);
  });

  it('awaits exit before removing its directory, and refuses subsequent spawns', async () => {
    vi.stubEnv('WITAN_CLI_TEST_MODE', 'tree');
    const provider = make();
    const pending = provider.chat([{ role: 'user', content: 'q' }]).catch((error) => error);
    await until(() => entries().some((entry) => entry.kind === 'grandchild'));
    await provider.dispose(); await pending;
    expect(entries().every((entry) => !alive(entry.pid))).toBe(true);
    expect(existsSync(provider.directory)).toBe(false);
    await expect(provider.chat([{ role: 'user', content: 'again' }])).rejects.toThrow(/disposed/);
    expect(entries().filter((entry) => entry.kind === 'generate')).toHaveLength(1);
  }, 10000);

  it('leaves caller-owned cwd and files intact', async () => {
    const marker = join(directory, 'owned-by-caller'); writeFileSync(marker, 'keep');
    const provider = make({ cwd: directory }); await provider.dispose(); await provider.dispose();
    expect(readFileSync(marker, 'utf8')).toBe('keep');
  });
});
