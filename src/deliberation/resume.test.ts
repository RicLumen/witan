/**
 * Item 4 slice 1: v1 checkpoint resume — boundary resume, pending
 * round resume (pause simulation), stage skips, decide pending, and
 * the credential refusal boundary. All providers are mocks; no network.
 */
import { describe, expect, it } from 'vitest';
import { deliberate, type DeliberationOptions } from './protocol.js';
import type { Checkpoint } from './checkpoint.js';
import type { WitanConfig, ParticipantConfig } from '../config/types.js';
import { MockProvider } from '../providers/mock.js';
import type { AIProvider } from '../providers/types.js';
import { currentSignal } from '../utils/cancellation.js';
import { SUMMARIZER_PROMPT, VERIFIER_PROMPT, DECIDER_PROMPT } from './prompts.js';
import { QuotaScheduler, QuotaLedger } from './scheduler.js';
import type { QuotaSnapshot } from '../persistence/stores.js';

const summaryJson = () =>
  `总结文本\n\`\`\`json\n${JSON.stringify({ conclusion: '总结结论', candidates: [] })}\n\`\`\``;
const verifyJson = () =>
  `核验意见\n\`\`\`json\n${JSON.stringify({ passed: true, issues: [], corrected_summary: '' })}\n\`\`\``;
const decideJson = (conclusion = '做 X') =>
  `决断\n\`\`\`json\n${JSON.stringify({
    conclusion, confidence: 'high', dissent: [],
    approved_actions: [{ title: '行动', detail: '做', owner: 'user', verification: '看' }],
  })}\n\`\`\``;

function testConfig(): WitanConfig {
  return {
    version: 1,
    participants: {
      alice: { transport: 'mock' },
      bob: { transport: 'mock' },
      carol: { transport: 'mock' },
    },
    roles: { deliberators: ['alice', 'bob'], decider: 'carol', summarizer: 'carol', verifier: 'alice' },
    deliberation: { max_rounds: 2 },
  };
}

/**
 * Per-run mock factory. `texts` tags every round reply so the test can
 * tell which run produced each transcript line. Returns the created
 * mocks per run for call-count assertions.
 */
function scripted(texts: string, opts: { hangBobRound2?: boolean } = {}) {
  const created: Record<string, MockProvider> = {};
  // Content-routed replies: resumed runs call providers in a different
  // order than fresh runs, so callIndex routing would misfire. Route by
  // prompt content instead (verify/summarize/decide prompts are distinct).
  const createProvider = ((id: string) => {
    let mock: MockProvider;
    if (id === 'alice') {
      mock = new MockProvider(id, {
        replies: (i: number, messages) =>
          messages[0].content.includes('待核验') ? verifyJson() : `${texts}-alice-call${i}`,
      });
    } else if (id === 'carol') {
      mock = new MockProvider(id, {
        replies: (i: number, messages) =>
          messages[0].content.includes('核验状态') ? decideJson() : summaryJson(),
      });
    } else {
      mock = new MockProvider(id, { replies: (i: number) => `${texts}-bob-call${i}` });
    }
    if (opts.hangBobRound2 && id === 'bob') {
      const inner = mock;
      const hanging = {
        ...inner,
        // Spread drops prototype methods: re-delegate availability or
        // preflight degrades the participant and the hang never happens.
        checkAvailability: () => inner.checkAvailability(),
        chat: async (messages: Parameters<AIProvider['chat']>[0], sys?: string) => {
          // Hang like a real provider call, but abort-aware (real
          // transports race against the ALS signal; a never-settling
          // promise alone would ignore abort entirely).
          if (inner.calls.length === 1) {
            const sig = currentSignal();
            return new Promise<string>((_, reject) => {
              sig?.addEventListener('abort', () => reject(new Error('Operation cancelled')), { once: true });
            });
          }
          return inner.chat(messages, sys);
        },
      } as AIProvider as MockProvider;
      // Keep .calls visible for assertions (spread copies the array ref).
      created[id] = hanging;
      return hanging;
    }
    created[id] = mock;
    return mock;
  }) as DeliberationOptions['createProvider'];
  return { createProvider, created };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('v1 checkpoint resume', () => {
  it('resumes from a round boundary without re-issuing completed calls', async () => {
    const config = testConfig();
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    const full1 = await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    expect(full1.status).toBe('completed');
    const round1 = checkpoints.find((c) => c.phase === 'round:1');
    expect(round1).toBeDefined();
    expect(round1!.calls_made).toBe(2);
    expect(round1!.frozen_roster.deliberators).toEqual(['alice', 'bob']);
    expect(checkpoints.map((c) => c.phase)).toEqual(['preflight', 'round:1', 'round:2', 'summarize', 'verify']);

    const run2 = scripted('R2');
    const checkpoints2: Checkpoint[] = [];
    const resumed = await deliberate('Q', config, {
      createProvider: run2.createProvider,
      resumeFrom: round1,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints2.push(cp),
    });
    expect(resumed.status).toBe('completed');
    // Completed phases are byte-identical; only the missing round re-ran.
    expect(resumed.rounds[0].responses.map((r) => r.text)).toEqual(
      full1.rounds[0].responses.map((r) => r.text),
    );
    expect(resumed.rounds[1].responses.map((r) => r.text)).toEqual(['R2-alice-call0', 'R2-bob-call0']);
    // Seed 2 + new attempts (round2: 2, summarize: 1, verify: 1, decide: 1).
    expect(resumed.callsMade).toBe(7);
    expect(resumed.startedAt).toBe(full1.startedAt);
    // No preflight / round:1 re-emission on the resumed run.
    expect(checkpoints2.map((c) => c.phase)).toEqual(['round:2', 'summarize', 'verify']);
    // Call counts prove no re-issue: alice round2 + verify, bob round2, carol summarize + decide.
    expect(run2.created.alice.calls.length).toBe(2);
    expect(run2.created.bob.calls.length).toBe(1);
    expect(run2.created.carol.calls.length).toBe(2);
  });

  it('resumes a paused round from pending: recorded calls kept, missing calls re-issued', async () => {
    const config = testConfig();
    const run1 = scripted('R1', { hangBobRound2: true });
    const checkpoints: Checkpoint[] = [];
    const holder: { current: import('./checkpoint.js').PendingStage | undefined } = { current: undefined };
    const controller = new AbortController();
    const promise = deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
      pendingHolder: holder,
      signal: controller.signal,
    });
    // Wait until alice's round-2 call has settled into pending, then abort.
    for (let i = 0; i < 200 && (holder.current?.phase !== 'round:2' || holder.current?.responses?.alice === undefined); i++) await sleep(10);
    expect(holder.current?.phase).toBe('round:2');
    expect(holder.current?.responses?.alice.ok).toBe(true);
    expect(holder.current?.responses?.bob).toBeUndefined();
    expect(holder.current?.views).toBeDefined();
    controller.abort();
    await expect(promise).rejects.toThrow();
    const round1 = checkpoints.find((c) => c.phase === 'round:1')!;
    const aliceRound2Text = holder.current!.responses!.alice.text!;

    const run2 = scripted('R2');
    const resumed = await deliberate('Q', config, {
      createProvider: run2.createProvider,
      resumeFrom: { ...round1, pending: holder.current },
      checkpointJobId: 'witan-1',
    });
    expect(resumed.status).toBe('completed');
    // Alice's round-2 text is the ORIGINAL (not re-issued); bob's is new.
    expect(resumed.rounds[1].responses.find((r) => r.participant === 'alice')!.text).toBe(aliceRound2Text);
    expect(resumed.rounds[1].responses.find((r) => r.participant === 'bob')!.text).toBe('R2-bob-call0');
    // Alice's resumed run only called verify; bob only round 2.
    expect(run2.created.alice.calls.length).toBe(1);
    expect(run2.created.alice.calls[0].messages[0].content).toContain('待核验');
    expect(run2.created.bob.calls.length).toBe(1);
    // Seed 2 + new attempts (bob round2, summarize, verify, decide).
    expect(resumed.callsMade).toBe(6);
  });

  it('skips completed stages from summarize/verify checkpoints', async () => {
    const config = testConfig();
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    const full1 = await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    const summarizeCp = checkpoints.find((c) => c.phase === 'summarize')!;
    const run2 = scripted('R2');
    const resumed = await deliberate('Q', config, {
      createProvider: run2.createProvider, resumeFrom: summarizeCp, checkpointJobId: 'witan-1',
    });
    expect(resumed.summaryMarkdown).toBe(full1.summaryMarkdown);
    expect(run2.created.carol.calls.length).toBe(1); // decide only, summarize not re-called
    expect(run2.created.alice.calls.length).toBe(1); // verify only

    const verifyCp = checkpoints.find((c) => c.phase === 'verify')!;
    const run3 = scripted('R3');
    const resumed3 = await deliberate('Q', config, {
      createProvider: run3.createProvider, resumeFrom: verifyCp, checkpointJobId: 'witan-1',
    });
    expect(resumed3.status).toBe('completed');
    expect(run3.created.alice.calls.length).toBe(0); // verify not re-called
    expect(run3.created.carol.calls.length).toBe(1); // decide only
    // No duplicated rounds stage entry on a summarize/verify resume.
    expect(resumed3.stages.map((s) => s.stage)).toEqual(['rounds', 'summarize', 'verify', 'decide']);
  });

  it('aborting a single-call stage records nothing and writes no boundary', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 1 };
    const base = scripted('R1');
    const created = base.created;
    const createProvider = ((id: string) => {
      const mock = base.createProvider!(id, {} as never) as MockProvider;
      if (id !== 'carol') return mock;
      // Hang the summarize call (abort-aware); all other carol calls delegate.
      return {
        ...mock,
        checkAvailability: () => mock.checkAvailability(),
        chat: async (messages: Parameters<AIProvider['chat']>[0], sys?: string) => {
          if (sys === SUMMARIZER_PROMPT) {
            const sig = currentSignal();
            return new Promise<string>((_, reject) => {
              sig?.addEventListener('abort', () => reject(new Error('Operation cancelled')), { once: true });
            });
          }
          return mock.chat(messages, sys);
        },
      } as AIProvider as MockProvider;
    }) as DeliberationOptions['createProvider'];
    const checkpoints: Checkpoint[] = [];
    const holder: { current: import('./checkpoint.js').PendingStage | undefined } = { current: undefined };
    const controller = new AbortController();
    const promise = deliberate('Q', config, {
      createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
      pendingHolder: holder,
      signal: controller.signal,
    });
    // Wait for the round boundary, then abort mid-summarize.
    for (let i = 0; i < 200 && !checkpoints.some((c) => c.phase === 'round:1'); i++) await sleep(10);
    expect(checkpoints.map((c) => c.phase)).toContain('round:1');
    await sleep(50);
    controller.abort();
    await expect(promise).rejects.toThrow();
    // A cancelled summarize is NOT a settled failure: no pending, no boundary.
    expect(holder.current).toBeUndefined();
    expect(checkpoints.map((c) => c.phase)).toEqual(['preflight', 'round:1']);
  });

  it('applies a settled decide pending without calling the decider', async () => {
    const config = testConfig();
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    const verifyCp = checkpoints.find((c) => c.phase === 'verify')!;
    const run2 = scripted('R2');
    const resumed = await deliberate('Q', config, {
      createProvider: run2.createProvider,
      resumeFrom: { ...verifyCp, pending: { phase: 'decide', result: { ok: true, output: decideJson('做 Y') } } },
      checkpointJobId: 'witan-1',
    });
    expect(resumed.decision.conclusion).toBe('做 Y');
    expect(run2.created.carol.calls.length).toBe(0);
    expect(run2.created.alice.calls.length).toBe(0);
  });

  it('refuses resume when a frozen credential no longer resolves, before any call', async () => {
    const keyed = testConfig();
    keyed.participants.alice = { transport: 'mock', api_key: 'k' };
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    await deliberate('Q', keyed, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    const round1 = checkpoints.find((c) => c.phase === 'round:1')!;
    expect(round1.frozen_roster.participants.find((p) => p.id === 'alice')!.had_credential).toBe(true);

    const unkeyed = testConfig();
    const run2 = scripted('R2');
    await expect(deliberate('Q', unkeyed, {
      createProvider: run2.createProvider, resumeFrom: round1, checkpointJobId: 'witan-1',
    })).rejects.toThrow('credential');
    expect(Object.keys(run2.created)).toEqual([]);

    // Config stays valid (roles reference only kept participants) but the
    // frozen roster's alice is gone: the engine itself must refuse.
    const dropped = testConfig();
    delete dropped.participants.alice;
    dropped.roles = { deliberators: ['bob'], decider: 'carol', summarizer: 'carol', verifier: 'bob' };
    const run3 = scripted('R3');
    await expect(deliberate('Q', dropped, {
      createProvider: run3.createProvider, resumeFrom: round1, checkpointJobId: 'witan-1',
    })).rejects.toThrow('no longer configured');
  });

  it('rejects topic mismatch and non-boundary phases', async () => {
    const config = testConfig();
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    const round1 = checkpoints.find((c) => c.phase === 'round:1')!;
    const run2 = scripted('R2');
    await expect(deliberate('OTHER', config, {
      createProvider: run2.createProvider, resumeFrom: round1, checkpointJobId: 'witan-1',
    })).rejects.toThrow('topic');
    await expect(deliberate('Q', config, {
      createProvider: run2.createProvider,
      resumeFrom: { ...round1, phase: 'decide' },
      checkpointJobId: 'witan-1',
    })).rejects.toThrow('boundary');
  });

  it('resuming from the last round keeps a partial rounds stage (no completed misreport)', async () => {
    // Regression for the round-2 review P1: a round:max_rounds
    // checkpoint is written inside the loop, before the 'rounds' stage
    // entry exists — so a full-restore resume must compute that entry
    // from the restored rounds instead of skipping it.
    const config = testConfig();
    config.deliberation = { max_rounds: 1 };
    const createProvider = ((id: string) => {
      if (id === 'alice') {
        return new MockProvider(id, {
          replies: (i: number, messages) =>
            messages[0].content.includes('待核验') ? verifyJson() : `alice-${i}`,
        });
      }
      if (id === 'bob') return new MockProvider(id, { replies: ['bob-reply'], failOnCall: new Set([0]) });
      return new MockProvider(id, {
        replies: (i: number, messages) =>
          messages[0].content.includes('核验状态') ? decideJson() : summaryJson(),
      });
    }) as DeliberationOptions['createProvider'];
    const checkpoints: Checkpoint[] = [];
    const fresh = await deliberate('Q', config, {
      createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    expect(fresh.status).toBe('partial');
    expect(fresh.stages.find((s) => s.stage === 'rounds')?.status).toBe('partial');
    const round1 = checkpoints.find((c) => c.phase === 'round:1')!;
    expect(round1.state).toBeDefined();
    expect((round1.state as { stages: unknown[] }).stages).toEqual([]);

    const run2 = scripted('R2');
    const resumed = await deliberate('Q', config, {
      createProvider: run2.createProvider,
      resumeFrom: round1,
      checkpointJobId: 'witan-1',
    });
    expect(resumed.stages.map((s) => s.stage)).toEqual(['rounds', 'summarize', 'verify', 'decide']);
    expect(resumed.stages.find((s) => s.stage === 'rounds')?.status).toBe('partial');
    expect(resumed.status).toBe('partial');
  });

  it('aborting the verify stage records nothing and writes no boundary', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 1 };
    const base = scripted('R1');
    const createProvider = ((id: string) => {
      const mock = base.createProvider!(id, {} as never) as MockProvider;
      if (id !== 'alice') return mock;
      return {
        ...mock,
        checkAvailability: () => mock.checkAvailability(),
        chat: async (messages: Parameters<AIProvider['chat']>[0], sys?: string) => {
          if (sys === VERIFIER_PROMPT) {
            const sig = currentSignal();
            return new Promise<string>((_, reject) => {
              sig?.addEventListener('abort', () => reject(new Error('Operation cancelled')), { once: true });
            });
          }
          return mock.chat(messages, sys);
        },
      } as AIProvider as MockProvider;
    }) as DeliberationOptions['createProvider'];
    const checkpoints: Checkpoint[] = [];
    const holder: { current: import('./checkpoint.js').PendingStage | undefined } = { current: undefined };
    const controller = new AbortController();
    const promise = deliberate('Q', config, {
      createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
      pendingHolder: holder,
      signal: controller.signal,
    });
    for (let i = 0; i < 200 && !checkpoints.some((c) => c.phase === 'summarize'); i++) await sleep(10);
    expect(checkpoints.map((c) => c.phase)).toContain('summarize');
    await sleep(50);
    controller.abort();
    await expect(promise).rejects.toThrow();
    expect(holder.current).toBeUndefined();
    expect(checkpoints.map((c) => c.phase)).toEqual(['preflight', 'round:1', 'summarize']);
  });

  it('aborting the decide stage records nothing and writes no boundary', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 1 };
    const base = scripted('R1');
    const createProvider = ((id: string) => {
      const mock = base.createProvider!(id, {} as never) as MockProvider;
      if (id !== 'carol') return mock;
      return {
        ...mock,
        checkAvailability: () => mock.checkAvailability(),
        chat: async (messages: Parameters<AIProvider['chat']>[0], sys?: string) => {
          if (sys === DECIDER_PROMPT) {
            const sig = currentSignal();
            return new Promise<string>((_, reject) => {
              sig?.addEventListener('abort', () => reject(new Error('Operation cancelled')), { once: true });
            });
          }
          return mock.chat(messages, sys);
        },
      } as AIProvider as MockProvider;
    }) as DeliberationOptions['createProvider'];
    const checkpoints: Checkpoint[] = [];
    const holder: { current: import('./checkpoint.js').PendingStage | undefined } = { current: undefined };
    const controller = new AbortController();
    const promise = deliberate('Q', config, {
      createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
      pendingHolder: holder,
      signal: controller.signal,
    });
    for (let i = 0; i < 200 && !checkpoints.some((c) => c.phase === 'verify'); i++) await sleep(10);
    expect(checkpoints.map((c) => c.phase)).toContain('verify');
    await sleep(50);
    controller.abort();
    await expect(promise).rejects.toThrow();
    expect(holder.current).toBeUndefined();
    expect(checkpoints.map((c) => c.phase)).toEqual(['preflight', 'round:1', 'summarize', 'verify']);
  });

  it('applies a settled summarize failure pending without calling the summarizer', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 1 };
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    const round1 = checkpoints.find((c) => c.phase === 'round:1')!;
    const paused: Checkpoint = {
      ...round1,
      pending: { phase: 'summarize', result: { ok: false, error: 'summarizer down' } },
    };
    const run2 = scripted('R2');
    const resumed = await deliberate('Q', config, {
      createProvider: run2.createProvider,
      resumeFrom: paused,
      checkpointJobId: 'witan-1',
    });
    expect(run2.created.carol.calls.filter((c) => c.systemPrompt === SUMMARIZER_PROMPT)).toHaveLength(0);
    expect(resumed.summaryStatus).toBe('failed');
    expect(resumed.parseErrors).toContain('summarizer failed: summarizer down');
    expect(resumed.status).toBe('partial');
  });

  it('resumes with the frozen request config, not the current config', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 2 };
    config.participants.alice = {
      transport: 'mock', system_prompt: 'FROZEN PROMPT', model: 'frozen-model',
      reasoning_effort: 'high', quota: { rpm: 6000, rpd: 8000 },
    };
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    const round1 = checkpoints.find((c) => c.phase === 'round:1')!;
    config.participants.alice = {
      transport: 'mock', system_prompt: 'CHANGED PROMPT', model: 'changed-model',
      reasoning_effort: 'low', quota: { rpm: 99 },
    };
    const run2 = scripted('R2');
    const constructed: { id: string; cfg: ParticipantConfig }[] = [];
    const createProvider = ((id: string, cfg: ParticipantConfig) => {
      constructed.push({ id, cfg });
      return run2.createProvider!(id, {} as never);
    }) as DeliberationOptions['createProvider'];
    await deliberate('Q', config, {
      createProvider,
      resumeFrom: round1,
      checkpointJobId: 'witan-1',
    });
    const round2Calls = run2.created.alice.calls.filter((c) => !c.messages[0].content.includes('待核验'));
    expect(round2Calls).toHaveLength(1);
    expect(round2Calls[0].systemPrompt).toContain('FROZEN PROMPT');
    expect(round2Calls[0].systemPrompt).not.toContain('CHANGED PROMPT');
    // The provider construction itself must use the frozen request
    // config — model, reasoning effort, and quota — not the changed one.
    const aliceCfg = constructed.find((c) => c.id === 'alice')!.cfg;
    expect(aliceCfg.model).toBe('frozen-model');
    expect(aliceCfg.reasoning_effort).toBe('high');
    expect(aliceCfg.quota).toEqual({ rpm: 6000, rpd: 8000 });
    expect(aliceCfg.system_prompt).toBe('FROZEN PROMPT');
    expect(constructed.some((c) => JSON.stringify(c.cfg).includes('CHANGED'))).toBe(false);
  });

  it('resumes a settled decide pending with an empty output instead of rejecting it', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 1 };
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    const verifyCp = checkpoints.find((c) => c.phase === 'verify')!;
    const run2 = scripted('R2');
    const resumed = await deliberate('Q', config, {
      createProvider: run2.createProvider,
      resumeFrom: { ...verifyCp, pending: { phase: 'decide', result: { ok: true, output: '' } } },
      checkpointJobId: 'witan-1',
    });
    expect(run2.created.carol.calls).toHaveLength(0);
    expect(resumed.stages.find((s) => s.stage === 'decide')?.status).toBe('partial');
  });

  it('restores saved outputs at the call cap and refuses only new attempts', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 2 };
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
    });
    const round1 = checkpoints.find((c) => c.phase === 'round:1')!;
    expect(round1.calls_made).toBe(2);
    const run2 = scripted('R2');
    const capped = new QuotaScheduler(2, undefined as never, { initialCallsMade: 2 });
    const resumed = await deliberate('Q', config, {
      createProvider: run2.createProvider,
      resumeFrom: round1,
      checkpointJobId: 'witan-1',
      scheduler: capped,
    });
    expect(run2.created.alice.calls).toHaveLength(0);
    expect(run2.created.bob.calls).toHaveLength(0);
    expect(resumed.rounds[0].responses.map((r) => r.text)).toEqual(['R1-alice-call0', 'R1-bob-call0']);
    expect(resumed.callsMade).toBe(2);
    expect(resumed.status).toBe('blocked');
  });

  it('restored outputs are never re-charged on the shared ledger', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 2 };
    const saved: QuotaSnapshot[] = [];
    const ledger = new QuotaLedger({ persistence: { load: () => undefined, save: (s) => { saved.push(s); } } });
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
      scheduler: new QuotaScheduler(200, ledger),
    });
    const round1 = checkpoints.find((c) => c.phase === 'round:1')!;
    const run2 = scripted('R2');
    await deliberate('Q', config, {
      createProvider: run2.createProvider,
      resumeFrom: round1,
      checkpointJobId: 'witan-1',
      scheduler: new QuotaScheduler(200, ledger),
    });
    // Fresh run: alice 3 (2 rounds + verify), bob 2, carol 2 (summarize +
    // decide). Resume adds only its 5 new calls (round 2 x2, summarize,
    // verify, decide) — the restored round:1 outputs cost nothing.
    const final = saved[saved.length - 1];
    expect(final.day_counts['participant:alice']?.count).toBe(5);
    expect(final.day_counts['participant:bob']?.count).toBe(3);
    expect(final.day_counts['participant:carol']?.count).toBe(4);
  });

  it('resumed calls charge the frozen quota_group, never the changed one', async () => {
    // Round-4 P3 follow-up: the frozen-config test covers model /
    // reasoning_effort / quota / system_prompt passthrough, but not
    // the actual ledger account a resumed call charges. This test pins
    // it: after the config moves alice to a new quota_group, the
    // resumed run's new alice calls must still land on the frozen
    // group, and the new group must see zero charges.
    const config = testConfig();
    config.deliberation = { max_rounds: 2 };
    config.participants.alice = { transport: 'mock', model: 'frozen-model', quota_group: 'g-old' };
    const saved: QuotaSnapshot[] = [];
    const ledger = new QuotaLedger({ persistence: { load: () => undefined, save: (s) => { saved.push(s); } } });
    const run1 = scripted('R1');
    const checkpoints: Checkpoint[] = [];
    await deliberate('Q', config, {
      createProvider: run1.createProvider,
      checkpointJobId: 'witan-1',
      onCheckpoint: (cp) => checkpoints.push(cp),
      scheduler: new QuotaScheduler(200, ledger),
    });
    // Fresh run charges alice's 3 calls (2 rounds + verify) to g-old.
    expect(saved[saved.length - 1].day_counts['group:g-old']?.count).toBe(3);
    const round1 = checkpoints.find((c) => c.phase === 'round:1')!;

    // Change the config: new group + new model. Frozen values must win.
    const resumedConfig = testConfig();
    resumedConfig.deliberation = { max_rounds: 2 };
    resumedConfig.participants.alice = { transport: 'mock', model: 'changed-model', quota_group: 'g-new' };
    const run2 = scripted('R2');
    const seenCfg: Record<string, ParticipantConfig> = {};
    const capturing: DeliberationOptions['createProvider'] = ((id: string, cfg: ParticipantConfig) => {
      seenCfg[id] = cfg;
      return (run2.createProvider as (id: string, cfg: ParticipantConfig) => AIProvider)(id, cfg);
    }) as DeliberationOptions['createProvider'];
    await deliberate('Q', resumedConfig, {
      createProvider: capturing,
      resumeFrom: round1,
      checkpointJobId: 'witan-1',
      scheduler: new QuotaScheduler(200, ledger),
    });
    // The provider was rebuilt from the frozen config, not the changed one.
    expect(seenCfg.alice.quota_group).toBe('g-old');
    expect(seenCfg.alice.model).toBe('frozen-model');
    // Resume adds only its 2 new alice calls (round 2 + verify), all on
    // the frozen group; the changed group is never charged.
    const final = saved[saved.length - 1];
    expect(final.day_counts['group:g-old']?.count).toBe(5);
    expect(final.day_counts['group:g-new']).toBeUndefined();
  });
});
