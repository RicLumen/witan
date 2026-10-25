import { describe, expect, it } from 'vitest';
import { SecurityFailure } from './security.js';
import { isTransientError } from '../utils/retry.js';
import { abortError, currentSignal } from '../utils/cancellation.js';
import { validateCheckpoint, type Checkpoint } from '../deliberation/checkpoint.js';
import { deliberate } from '../deliberation/protocol.js';
import { AuditLedger } from '../consensus/audit.js';
import { CallBudget, TokenBudget, meteredCall, type CallClass, type MeteringCtx } from '../consensus/metering.js';
import { ClaudeCodeProvider } from '../providers/cli/claude-code.js';
import type { AIProvider, ChatMessage, ProviderStatus } from '../providers/types.js';
import type { WitanConfig } from '../config/types.js';

class FailingProvider implements AIProvider {
  readonly name = 'a';
  readonly transport = 'mock';
  readonly model = 'mock';
  readonly toolPolicy = 'disabled' as const;
  async chat(): Promise<string> {
    throw new SecurityFailure('isolation failed in test');
  }
  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
}

class OkProvider implements AIProvider {
  readonly name = 'a';
  readonly transport = 'mock';
  readonly model = 'mock';
  readonly toolPolicy = 'disabled' as const;
  async chat(): Promise<string> {
    return 'mock reply';
  }
  async checkAvailability(): Promise<ProviderStatus> {
    return { available: true, detail: 'mock' };
  }
}

const config = (): WitanConfig => ({
  version: 1,
  participants: { a: { transport: 'mock' } },
  roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
  deliberation: { max_rounds: 1 },
});

const markedCheckpoint = (): Checkpoint => validateCheckpoint({
  schema_version: 1,
  protocol: 'v1',
  job_id: 'j1',
  phase: 'preflight',
  state: { rounds: [], summaryMarkdown: '', summaryStatus: 'skipped', verification: null, stages: [], parseErrors: [], degraded: [], startedAt: '2026-01-01T00:00:00.000Z' },
  calls_made: 0,
  topic: 'q',
  frozen_roster: { deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false, verifier: null, degraded: [], participants: [{ id: 'a', transport: 'mock' }] },
  updated_at: '2026-01-01T00:00:00.000Z',
  max_rounds: 1,
  roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
  security_failed: true,
});

describe('SecurityFailure (P1-4)', () => {
  it('is never transient, even with a timeout-worded message', () => {
    expect(isTransientError(new SecurityFailure('snapshot verification timeout'))).toBe(false);
    expect(isTransientError(new SecurityFailure('isolation failed'))).toBe(false);
  });

  it('provider publish failures surface as SecurityFailure, not ordinary errors', async () => {
    const provider = new ClaudeCodeProvider({
      name: 'a',
      binary: '/bin/sh',
      restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir: '/tmp' },
    });
    await expect(provider.chat([{ role: 'user', content: 'x' }], undefined, {
      restrictedRead: { docs: [{ name: '../evil.md', content: 'x' }] },
    })).rejects.toBeInstanceOf(SecurityFailure);
  });

  it('v1 aborts the run on SecurityFailure instead of degrading the participant', async () => {
    await expect(deliberate('q', config(), { createProvider: () => new FailingProvider() }))
      .rejects.toBeInstanceOf(SecurityFailure);
  });

  it('v1 cancels in-flight sibling calls when one participant fails securely (round-2 item 4)', async () => {
    let abortedB = false;
    let completedB = false;
    class HangingProvider implements AIProvider {
      readonly name = 'b';
      readonly transport = 'mock';
      readonly model = 'mock';
      readonly toolPolicy = 'disabled' as const;
      async chat(): Promise<string> {
        const sig = currentSignal();
        return new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => { completedB = true; resolve('b-text'); }, 500);
          sig?.addEventListener('abort', () => {
            abortedB = true;
            clearTimeout(timer);
            reject(abortError(sig));
          }, { once: true });
        });
      }
      async checkAvailability(): Promise<ProviderStatus> {
        return { available: true, detail: 'mock' };
      }
    }
    const twoConfig: WitanConfig = {
      version: 1,
      participants: { a: { transport: 'mock' }, b: { transport: 'mock' } },
      roles: { deliberators: ['a', 'b'], decider: 'a', summarizer: 'a', verifier: 'a' },
      deliberation: { max_rounds: 1 },
    };
    await expect(deliberate('q', twoConfig, {
      createProvider: (id: string) => (id === 'a' ? new FailingProvider() : new HangingProvider()),
    })).rejects.toBeInstanceOf(SecurityFailure);
    // Without run-level cancel, B would still complete at 500 ms after
    // the run already died; with it, B observes the abort promptly.
    await new Promise((r) => setTimeout(r, 700));
    expect(abortedB).toBe(true);
    expect(completedB).toBe(false);
  });

  it('v2 meteredCall rethrows SecurityFailure instead of absorbing it as absent', async () => {
    const ctx: MeteringCtx = {
      calls: new CallBudget({ phase1: 5 } as Record<CallClass, number>),
      tokens: new TokenBudget(1_000_000),
      usage: [],
      audit: new AuditLedger(),
      parseErrors: [],
    };
    await expect(meteredCall(ctx, 'phase1', 'p1', new FailingProvider(), 'hello', 'phase1:p1'))
      .rejects.toBeInstanceOf(SecurityFailure);
  });

  it('resume refuses a checkpoint carrying the security-failure marker', async () => {
    const cp = markedCheckpoint();
    expect(cp.security_failed).toBe(true);
    await expect(deliberate('q', config(), {
      createProvider: () => new OkProvider(),
      resumeFrom: cp,
      checkpointJobId: 'j1',
    })).rejects.toThrow(/security-failure terminal marker/);
    const { security_failed: _dropped, ...unmarked } = cp as unknown as Record<string, unknown>;
    const result = await deliberate('q', config(), {
      createProvider: () => new OkProvider(),
      resumeFrom: unmarked as unknown as Checkpoint,
      checkpointJobId: 'j1',
    });
    expect(result.status).not.toBe('blocked');
  });
});
