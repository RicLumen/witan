/**
 * UAA-L15: `witan deliberate --protocol v2` prints receipt lines and
 * quota-pool lines from the same run that writes `usage` on the result.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { collectV2Receipts } from './deliberation/output.js';
import type { AttemptUsage } from './consensus/metering.js';

const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function launch(args: string[], stateDir: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/cli.ts'), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WITAN_STATE_DIR: stateDir, WITAN_STATE_VOLATILE: '0' },
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr!.on('data', (chunk) => { stderr += String(chunk); });
  const closed = new Promise<number | null>((resolvePromise, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolvePromise(code));
  });
  return { closed, output: () => ({ stdout, stderr }) };
}

describe('v2 CLI receipt and pool output', () => {
  it('prints receipts and pools, and the JSON usage is the projected ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-v2-receipts-'));
    dirs.push(dir);
    const configFile = join(dir, 'config.yaml');
    const outputFile = join(dir, 'result.json');
    writeFileSync(configFile, [
      'version: 1',
      'participants:',
      '  alice:',
      '    transport: mock',
      '    quota:',
      '      billing_type: subscription',
      '      pool_state: declared',
      '      remaining: 4',
      '      remaining_unit: requests',
      '      remaining_source: manual',
      "      remaining_observed_at: '2026-10-31T00:00:00.000Z'",
      '  bob: { transport: mock }',
      '  carol: { transport: mock }',
      'roles:',
      '  deliberators: [alice, bob, carol]',
      '  decider: carol',
      '  summarizer: carol',
      '  verifier: bob',
      'consensus_v2: { K_select: 1, confirm_window_ms: 1000 }',
      '',
    ].join('\n'));
    const run = launch(
      ['deliberate', 'topic', '-c', configFile, '--protocol', 'v2', '-o', outputFile],
      join(dir, 'state'),
    );
    const code = await Promise.race([
      run.closed,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('v2 deliberate timed out')), 30000)),
    ]);
    const { stdout, stderr } = run.output();
    expect(code, stderr).toBe(0);
    expect(stdout).toContain('Receipts (requested / reported; mismatch flagged, unknown never zero):');
    expect(stdout).toContain('回执未报');
    expect(stdout).toContain('Quota pools (remaining unknown is never zero or unlimited; descriptions merge current declarations with retained last-known values):');
    expect(stdout).toContain('participant:alice');
    expect(stdout).toContain('剩余 4');
    const result = JSON.parse(readFileSync(outputFile, 'utf8')) as { usage: AttemptUsage[]; callsMade: number };
    expect(result.callsMade).toBeGreaterThan(0);
    expect(result.usage.length).toBe(result.callsMade);
    expect(collectV2Receipts(result.usage).every((entry, i) => entry.attemptId === result.usage[i].attemptId && entry.ok === result.usage[i].ok)).toBe(true);
    expect(result.usage.some((row) => row.requestedModel === 'mock' && row.reportedModel === null)).toBe(true);
  }, 35000);
});
