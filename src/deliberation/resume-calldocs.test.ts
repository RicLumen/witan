/**
 * P1-2 (PR #50 round 1): resume re-verification and frozen call-docs
 * gate. The resume branch must (a) rebuild restricted_read from the
 * frozen roster (proxy URL fresh from current config) and re-verify
 * caller-supplied evidence against the rebuilt provider BEFORE any
 * scheduling, and (b) verify a re-issued call's supplier docs against
 * the frozen manifest before dispatch. All providers are stubs — no
 * sandbox is spawned; the gates throw before any call is issued.
 */
import { describe, expect, it } from 'vitest';
import { deliberate, type DeliberationOptions } from './protocol.js';
import type { Checkpoint } from './checkpoint.js';
import type { WitanConfig } from '../config/types.js';
import type { AIProvider } from '../providers/types.js';
import { EVIDENCE_KINDS, type EvidenceCapability, type EvidenceRecord } from '../admission/evidence.js';
import { createManifest, issueCallSnapshot } from '../admission/manifest.js';
import { abortError, currentSignal } from '../utils/cancellation.js';

const BINDING = { implementation: 'claude-code:/bin/sh', configHash: 'stub-hash' };

function boundEvidence(implementation: string, configHash: string): EvidenceCapability {
  const record = (kind: EvidenceRecord['kind']): EvidenceRecord => ({ kind, implementation, configHash, issuedAt: 1000 });
  return { records: EVIDENCE_KINDS.map(record) };
}

const summaryJson = () =>
  `总结文本\n\`\`\`json\n${JSON.stringify({ conclusion: '总结结论', candidates: [] })}\n\`\`\``;
const decideJson = () =>
  `决断\n\`\`\`json\n${JSON.stringify({
    conclusion: '做 X', confidence: 'high', dissent: [],
    approved_actions: [{ title: '行动', detail: '做', owner: 'user', verification: '看' }],
  })}\n\`\`\``;

/** Stub with a fixed restricted-read binding; chat routes by prompt content. */
function stubProvider(): AIProvider {
  return {
    name: 'a',
    transport: 'mock',
    checkAvailability: async () => ({ available: true, detail: 'stub' }),
    chat: async (messages: Parameters<AIProvider['chat']>[0]) => {
      const content = messages[0]?.content ?? '';
      if (content.includes('核验状态')) return decideJson();
      if (content.includes('以下是完整的辩论记录')) return summaryJson();
      return 'stub-round';
    },
    restrictedReadBinding: () => ({ ...BINDING }),
  } as unknown as AIProvider;
}

function testConfig(): WitanConfig {
  return {
    version: 1,
    participants: {
      a: { transport: 'mock', restricted_read: { proxy_url: 'http://127.0.0.1:9' } },
    },
    roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
    deliberation: { max_rounds: 1 },
  };
}

function baseCheckpoint(overrides: Partial<Checkpoint> = {}): Checkpoint {
  return {
    schema_version: 1,
    protocol: 'v1',
    job_id: 'j1',
    phase: 'preflight',
    state: {
      rounds: [], summaryMarkdown: '', summaryStatus: 'skipped', verification: null,
      stages: [], parseErrors: [], degraded: [], startedAt: '2026-01-01T00:00:00.000Z',
    },
    calls_made: 0,
    topic: 'q',
    frozen_roster: {
      deliberators: ['a'], decider: 'a', summarizer: 'a', summarizerFallback: false,
      verifier: 'a', degraded: [],
      participants: [{ id: 'a', transport: 'mock', restricted_read: { proxy_url: 'http://127.0.0.1:9' } }],
    },
    max_rounds: 1,
    roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Checkpoint;
}

/**
 * A pause DURING round 1: the boundary phase is still 'preflight'
 * (round 1 not completed) and the in-flight round lives in pending.
 * (phase 'round:1' would mean round 1 already completed.)
 */
function pendingRound1Checkpoint(pending: Checkpoint['pending']): Checkpoint {
  return baseCheckpoint({ pending });
}

describe('v1 resume restricted-read gates (P1-2)', () => {
  it('re-verifies evidence on resume: matching evidence proceeds, none refuses', async () => {
    const config = testConfig();
    const opts = (evidence: EvidenceCapability | undefined): DeliberationOptions => ({
      createProvider: () => stubProvider(),
      resumeFrom: baseCheckpoint(),
      evidenceByParticipant: evidence ? { a: evidence } : {},
    });
    const ok = await deliberate('q', config, opts(boundEvidence(BINDING.implementation, BINDING.configHash)));
    expect(ok.status).not.toBe('blocked');
    await expect(deliberate('q', config, opts(undefined))).rejects.toThrow(/re-verification failed/);
    await expect(deliberate('q', config, opts(boundEvidence('claude-code:/other', BINDING.configHash)))).rejects.toThrow(/re-verification failed/);
  });

  it('refuses resume when current config drops frozen restricted_read', async () => {
    const config = testConfig();
    delete (config.participants.a as { restricted_read?: unknown }).restricted_read;
    await expect(deliberate('q', config, {
      createProvider: () => stubProvider(),
      resumeFrom: baseCheckpoint(),
      evidenceByParticipant: { a: boundEvidence(BINDING.implementation, BINDING.configHash) },
    })).rejects.toThrow(/no longer configured/);
  });

  it('verifies frozen call docs on re-issue: mismatch refuses, match proceeds', async () => {
    const config = testConfig();
    const manifest = createManifest([{ name: 'a.md', content: 'hello' }]);
    const snapshot = issueCallSnapshot(manifest, 'a', 'deliberate', 1000, 0);
    const checkpoint = pendingRound1Checkpoint({ phase: 'round:1', responses: {}, callDocs: { a: { manifest, snapshot } } });
    const evidence = { a: boundEvidence(BINDING.implementation, BINDING.configHash) };
    // Mismatch: supplier returns different content for the same name.
    await expect(deliberate('q', config, {
      createProvider: () => stubProvider(),
      resumeFrom: checkpoint,
      evidenceByParticipant: evidence,
      restrictedReadDocs: () => [{ name: 'a.md', content: 'DIFFERENT' }],
    })).rejects.toThrow(/frozen call docs mismatch/);
    // Match: supplier returns exactly the frozen docs; the run proceeds.
    const ok = await deliberate('q', config, {
      createProvider: () => stubProvider(),
      resumeFrom: checkpoint,
      evidenceByParticipant: evidence,
      restrictedReadDocs: () => [{ name: 'a.md', content: 'hello' }],
    });
    expect(ok.status).not.toBe('blocked');
  });

  it('treats a resumed call with no frozen entry as a fresh call (no gate)', async () => {
    const config = testConfig();
    const checkpoint = pendingRound1Checkpoint({ phase: 'round:1', responses: {} });
    const ok = await deliberate('q', config, {
      createProvider: () => stubProvider(),
      resumeFrom: checkpoint,
      evidenceByParticipant: { a: boundEvidence(BINDING.implementation, BINDING.configHash) },
      restrictedReadDocs: () => [{ name: 'a.md', content: 'anything' }],
    });
    expect(ok.status).not.toBe('blocked');
  });

  it('carries unsettled frozen docs across a second pause (round-2 item 3)', async () => {
    const config: WitanConfig = {
      version: 1,
      participants: {
        a: { transport: 'mock', restricted_read: { proxy_url: 'http://127.0.0.1:9' } },
        b: { transport: 'mock', restricted_read: { proxy_url: 'http://127.0.0.1:9' } },
      },
      roles: { deliberators: ['a', 'b'], decider: 'a', summarizer: 'a', verifier: 'a' },
      deliberation: { max_rounds: 1 },
    };
    const manifestA = createManifest([{ name: 'a.md', content: 'hello' }]);
    const manifestB = createManifest([{ name: 'b.md', content: 'world' }]);
    const frozenA = { manifest: manifestA, snapshot: issueCallSnapshot(manifestA, 'a', 'deliberate', 1000, 0) };
    const frozenB = { manifest: manifestB, snapshot: issueCallSnapshot(manifestB, 'b', 'deliberate', 1000, 0) };
    const checkpoint = {
      ...baseCheckpoint({
        frozen_roster: {
          deliberators: ['a', 'b'], decider: 'a', summarizer: 'a', summarizerFallback: false,
          verifier: 'a', degraded: [],
          participants: [
            { id: 'a', transport: 'mock', restricted_read: { proxy_url: 'http://127.0.0.1:9' } },
            { id: 'b', transport: 'mock', restricted_read: { proxy_url: 'http://127.0.0.1:9' } },
          ],
        },
        roles: { deliberators: ['a', 'b'], decider: 'a', summarizer: 'a', verifier: 'a' },
      }),
      pending: {
        phase: 'round:1',
        responses: { b: { ok: true, text: 'b-done' } },
        callDocs: { a: frozenA, b: frozenB },
      },
    } as Checkpoint;
    // A's call hangs until abort; B is restored and never re-issued.
    const hanging = (id: string): AIProvider => ({
      name: id,
      transport: 'mock',
      checkAvailability: async () => ({ available: true, detail: 'stub' }),
      chat: async (messages: Parameters<AIProvider['chat']>[0]) => {
        const content = messages[0]?.content ?? '';
        if (content.includes('核验状态')) return decideJson();
        if (content.includes('以下是完整的辩论记录')) return summaryJson();
        const sig = currentSignal();
        return new Promise<string>((_resolve, reject) => {
          sig?.addEventListener('abort', () => reject(abortError(sig)), { once: true });
        });
      },
      restrictedReadBinding: () => ({ ...BINDING }),
    }) as unknown as AIProvider;
    const controller = new AbortController();
    const holder: { current: Checkpoint['pending'] } = { current: undefined };
    const run = deliberate('q', config, {
      createProvider: (id: string) => hanging(id),
      resumeFrom: checkpoint,
      evidenceByParticipant: {
        a: boundEvidence(BINDING.implementation, BINDING.configHash),
        b: boundEvidence(BINDING.implementation, BINDING.configHash),
      },
      restrictedReadDocs: (id: string) => (id === 'a' ? [{ name: 'a.md', content: 'hello' }] : [{ name: 'b.md', content: 'world' }]),
      signal: controller.signal,
      pendingHolder: holder,
    });
    setTimeout(() => controller.abort(), 100);
    await expect(run).rejects.toThrow();
    // The second pause must still flush A's frozen docs (carried), while
    // B's settled entry is excluded (restored, never re-issued).
    expect(holder.current?.callDocs?.a?.manifest.id).toBe(manifestA.id);
    expect(holder.current?.callDocs?.b).toBeUndefined();
  });
});
