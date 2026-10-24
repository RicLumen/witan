/**
 * Item 4 slice 3: v2 graceful-pause pending consumption.
 *
 * A run is observed mid-phase-2 (carol's ballot delayed 500ms while
 * alice+bob settle immediately): the holder snapshot taken while the
 * run is suspended in phase 2 — exactly what a shutdown flush would
 * read — must carry alice+bob's settled ballots and NO carol entry
 * (absent = not executed). A resume from the phase-1 boundary
 * checkpoint + that pending must:
 * - NOT re-issue alice/bob's ballots (no ballot-marker call on their
 *   fresh mocks);
 * - re-issue carol's ballot (ballot-marker call present);
 * - interpret restored ballots under the PAUSED run's label maps
 *   (phase 2 completes ok — a re-shuffle would mis-target them);
 * - terminate (later phases degrade to blocked on garbage replies).
 *
 * Note: aborting is NOT the way to capture mid-phase pending here —
 * meteredCall absorbs an abort as a per-call null, so the run marches
 * on instead of stopping. The delay-and-snapshot approach mirrors the
 * real pause path (flush reads a live holder mid-phase).
 */
import { describe, it, expect } from 'vitest';
import { deliberateV2 } from './protocol.js';
import { MockProvider } from '../providers/mock.js';
import type { ChatMessage } from '../providers/types.js';
import type { WitanConfig } from '../config/types.js';
import type { Checkpoint, PendingStage } from '../deliberation/checkpoint.js';
import { withAbortSignal } from '../utils/cancellation.js';
import { QuotaLedger, QuotaScheduler } from '../deliberation/scheduler.js';

const TOPIC = '如何降低系统 P99 延迟？';
const BALLOT = '[witan-v2:phase-2-ballot]';
const PROPOSAL = '[witan-v2:phase-1-proposal]';

const json = (v: unknown) => '```json\n' + JSON.stringify(v) + '\n```';

const proposalJson = (summaryTag: string, direction: string, riskText: string) =>
  json({
    direction,
    proposal: `${direction}的详细方案正文。`,
    goal: '降低系统 P99 延迟',
    constraints: ['不丢失数据'],
    key_actions: ['部署', '验证'],
    numeric_conditions: ['TTL=60s'],
    applies_when: '读多写少',
    not_applies_when: '强一致场景',
    confidence: 'high',
    key_risks: [{ text: riskText, severity: 'major' }],
    summary: `${summaryTag} ${direction}摘要。`,
  });

const phase1: Record<string, string> = {
  alice: proposalJson('SUMMARY-A', '缓存优先方案', '缓存穿透导致 DB 过载'),
  bob: proposalJson('SUMMARY-B', '队列削峰方案', '队列堆积延迟增高'),
  carol: proposalJson('SUMMARY-C', '限流降级方案', '限流阈值误伤正常流量'),
};

/** Same ballot construction as the golden harness (resume.test.ts). */
function ballotFor(messages: ChatMessage[], ownTag: string, firstTag: string, secondTag: string): string {
  const text = messages.map((m) => m.content).join('\n');
  const labelOf = (tag: string): string => {
    const parts = text.split(/--- 方案 (\S+) ---/);
    for (let i = 1; i + 1 < parts.length; i += 2) {
      if (parts[i + 1].includes(tag)) return parts[i];
    }
    throw new Error(`label not found for ${tag}`);
  };
  const first = labelOf(firstTag);
  const second = labelOf(secondTag);
  const own = labelOf(ownTag);
  if (first === own || second === own) throw new Error('mock voted for self');
  return json({
    ranked: [first, second],
    scores: { [first]: 9, [second]: 7 },
    reasons: { [first]: '最符合目标', [second]: '备选可行' },
    reason: '按目标匹配度排序',
  });
}

function e2eConfig(): WitanConfig {
  return {
    version: 1,
    participants: {
      alice: { transport: 'mock' },
      bob: { transport: 'mock' },
      carol: { transport: 'mock' },
    },
    roles: {
      deliberators: ['alice', 'bob', 'carol'],
      decider: 'carol',
      summarizer: 'carol',
      verifier: 'bob',
    },
    consensus_v2: { K_select: 1, confirm_window_ms: 5000 },
  };
}

const ballotCalls = (m: MockProvider) =>
  m.calls.filter((c) => c.messages.map((x) => x.content).join('\n').includes(BALLOT));

describe('v2 phase-2 pending consumption', () => {
  it('pauses mid-ballot and resumes restoring settled ballots only', async () => {
    // ---- Paused run: alice+bob ballot immediately, carol delayed. ----
    const replyFor = (id: string, own: string, first: string, second: string) =>
      (_i: number, messages: ChatMessage[]): string => {
        const text = messages.map((m) => m.content).join('\n');
        if (text.includes(BALLOT)) return ballotFor(messages, own, first, second);
        if (text.includes(PROPOSAL)) return phase1[id];
        return 'mock reply';
      };
    const pausedMocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice', { replies: replyFor('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
      bob: new MockProvider('bob', { replies: replyFor('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
      carol: new MockProvider('carol', { replies: replyFor('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
    };
    // Carol's ballot is delayed, not hanging: the run stays suspended
    // in phase 2 long enough to snapshot the holder, then finishes on
    // its own (later phases degrade on garbage replies). The override
    // records the call itself (base chat would double-record).
    pausedMocks.carol.chat = async (messages, systemPrompt) => {
      pausedMocks.carol.calls.push({ messages, systemPrompt });
      const text = messages.map((m) => m.content).join('\n');
      if (text.includes(BALLOT)) {
        await new Promise((r) => setTimeout(r, 500));
        return ballotFor(messages, 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B');
      }
      if (text.includes(PROPOSAL)) return phase1.carol;
      return 'mock reply';
    };
    const holder: { current: PendingStage | undefined } = { current: undefined };
    let phase1cp: Checkpoint | undefined;
    const runPromise = deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => pausedMocks[id],
      pendingHolder: holder,
      checkpointJobId: 'paused',
      onCheckpoint: (cp) => {
        if (cp.phase === 'phase1') phase1cp = JSON.parse(JSON.stringify(cp)) as Checkpoint;
      },
    });
    // Wait for the holder to carry BOTH settled ballots (not just
    // dispatch: recording happens after each call settles). Carol's
    // ballot is still in flight, so the run is suspended in phase 2.
    const deadline = Date.now() + 10000;
    while (
      holder.current?.responses?.['phase2:alice'] === undefined ||
      holder.current?.responses?.['phase2:bob'] === undefined
    ) {
      if (Date.now() > deadline) throw new Error('settled ballots never recorded');
      await new Promise((r) => setTimeout(r, 10));
    }
    // Snapshot NOW, deep-copied: the holder keeps mutating once the
    // run continues after carol's delayed ballot lands.
    const pendingSnap = JSON.parse(JSON.stringify(holder.current)) as PendingStage;
    expect(phase1cp).toBeDefined();
    // Let the paused run finish on its own; its final status is
    // irrelevant to this test (only the snapshot + resume matter).
    await runPromise.catch(() => {});
    // ---- Snapshot assertions: settled recorded, absent not executed. ----
    expect(pendingSnap.phase).toBe('phase2');
    expect(Object.keys(pendingSnap.responses ?? {}).sort()).toEqual(['phase2:alice', 'phase2:bob']);
    expect(pendingSnap.responses?.['phase2:alice']?.ok).toBe(true);
    expect(pendingSnap.responses?.['phase2:bob']?.ok).toBe(true);
    // Label maps frozen for every voter (restored or not).
    expect(Object.keys(pendingSnap.labelMaps ?? {}).sort()).toEqual(['alice', 'bob', 'carol']);

    // ---- Resume: fresh mocks, valid ballots, garbage later. ----
    const pauseCp = JSON.parse(JSON.stringify({ ...phase1cp!, pending: pendingSnap })) as Checkpoint;
    const freshMocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice', { replies: replyFor('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
      bob: new MockProvider('bob', { replies: replyFor('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
      carol: new MockProvider('carol', { replies: replyFor('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
    };
    const resumed = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => freshMocks[id],
      resumeFrom: pauseCp,
      // Same job resuming: checkpointJobId must match resumeFrom.job_id.
      checkpointJobId: 'paused',
      // Holder present (as JobManager always passes) — restore must
      // not depend on it, but the resumed run's own pause stays possible.
      pendingHolder: { current: undefined },
    });
    // Restored, never re-issued:
    expect(ballotCalls(freshMocks.alice)).toHaveLength(0);
    expect(ballotCalls(freshMocks.bob)).toHaveLength(0);
    // Absent, re-issued:
    expect(ballotCalls(freshMocks.carol).length).toBeGreaterThanOrEqual(1);
    // Restored ballots counted under the paused run's maps:
    expect(resumed.phases.find((p) => p.phase === 'phase2')?.status).toBe('ok');
    expect(['completed', 'partial', 'blocked']).toContain(resumed.status);
  }, 30000);

  it('aborts mid-phase-2 by throwing, never by degrading to blocked', async () => {
    // Same setup, but carol's ballot never resolves and the run is
    // aborted: the run must THROW (so JobManager pause-marks and the
    // flushed pause checkpoint survives) instead of degrading through
    // the remaining phases into a blocked settlement that deletes it.
    const replyFor = (id: string, own: string, first: string, second: string) =>
      (_i: number, messages: ChatMessage[]): string => {
        const text = messages.map((m) => m.content).join('\n');
        if (text.includes(BALLOT)) return ballotFor(messages, own, first, second);
        if (text.includes(PROPOSAL)) return phase1[id];
        return 'mock reply';
      };
    const mocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice', { replies: replyFor('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
      bob: new MockProvider('bob', { replies: replyFor('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
      carol: new MockProvider('carol', { replies: replyFor('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
    };
    mocks.carol.chat = async (messages, systemPrompt) => {
      mocks.carol.calls.push({ messages, systemPrompt });
      const text = messages.map((m) => m.content).join('\n');
      if (text.includes(BALLOT)) return new Promise<string>(() => {});
      if (text.includes(PROPOSAL)) return phase1.carol;
      return 'mock reply';
    };
    const controller = new AbortController();
    const holder: { current: PendingStage | undefined } = { current: undefined };
    const runPromise = withAbortSignal(controller.signal, () =>
      deliberateV2(TOPIC, e2eConfig(), {
        createProvider: (id) => mocks[id],
        pendingHolder: holder,
        checkpointJobId: 'aborted',
      }),
    );
    const deadline = Date.now() + 10000;
    while (
      holder.current?.responses?.['phase2:alice'] === undefined ||
      holder.current?.responses?.['phase2:bob'] === undefined
    ) {
      if (Date.now() > deadline) throw new Error('settled ballots never recorded');
      await new Promise((r) => setTimeout(r, 10));
    }
    controller.abort();
    // This runtime's DOMException is an Error instance, so abortError
    // passes the signal reason's text through verbatim.
    await expect(runPromise).rejects.toThrow('This operation was aborted');
    // Stopped in phase 2: no degraded nulls, no later phases.
    expect(holder.current?.phase).toBe('phase2');
    expect(Object.keys(holder.current?.responses ?? {}).sort()).toEqual(['phase2:alice', 'phase2:bob']);
  }, 30000);
});

describe('v2 phase-2 pending consumption, review-round-1 fixes', () => {
  /** Capture a real phase-1 checkpoint (ballots garbage → run blocks; only phase1 matters). */
  async function capturePhase1(jobId: string): Promise<Checkpoint> {
    const captured = new Map<string, Checkpoint>();
    const mocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice', { replies: (_i, m) => (m.map((x) => x.content).join('\n').includes(PROPOSAL) ? phase1.alice : 'mock reply') }),
      bob: new MockProvider('bob', { replies: (_i, m) => (m.map((x) => x.content).join('\n').includes(PROPOSAL) ? phase1.bob : 'mock reply') }),
      carol: new MockProvider('carol', { replies: (_i, m) => (m.map((x) => x.content).join('\n').includes(PROPOSAL) ? phase1.carol : 'mock reply') }),
    };
    await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks[id],
      checkpointJobId: jobId,
      onCheckpoint: (cp) => { captured.set(cp.phase, JSON.parse(JSON.stringify(cp)) as Checkpoint); },
    });
    const cp = captured.get('phase1');
    if (!cp) throw new Error(`no phase1 checkpoint (got ${[...captured.keys()].join(',')})`);
    return cp;
  }

  const freshMocks = (): Record<string, MockProvider> => {
    const replyFor = (id: string, own: string, first: string, second: string) =>
      (_i: number, messages: ChatMessage[]): string => {
        const text = messages.map((m) => m.content).join('\n');
        if (text.includes(BALLOT)) return ballotFor(messages, own, first, second);
        if (text.includes(PROPOSAL)) return phase1[id];
        return 'mock reply';
      };
    return {
      alice: new MockProvider('alice', { replies: replyFor('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
      bob: new MockProvider('bob', { replies: replyFor('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
      carol: new MockProvider('carol', { replies: replyFor('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
    };
  };

  it('suppresses ballot restore when the frozen label map is missing or truncated', async () => {
    const phase1cp = await capturePhase1('maptest');
    if (phase1cp.protocol !== 'v2') throw new Error('expected a v2 checkpoint');
    const state = phase1cp.state as { proposals?: { proposal_id: string; author: string }[] };
    const proposals = state.proposals;
    if (!proposals || proposals.length !== 3) throw new Error('phase1 checkpoint carries no 3 proposals');
    const pidOf = (author: string): string => {
      const p = proposals.find((x: { author: string }) => x.author === author);
      if (!p) throw new Error(`no proposal for ${author}`);
      return p.proposal_id;
    };
    // Bob's saved ballot, valid under this invented frozen map.
    const bobMap: Record<string, string> = { A: pidOf('alice'), B: pidOf('bob'), C: pidOf('carol') };
    const bobBallot = json({
      ranked: ['A', 'C'],
      scores: { A: 9, C: 7 },
      reasons: { A: '最符合目标', C: '备选可行' },
      reason: '按目标匹配度排序',
    });
    const variants: { name: string; labelMaps: Record<string, Record<string, string>> }[] = [
      { name: 'missing', labelMaps: { bob: bobMap } },
      { name: 'truncated', labelMaps: { alice: { A: pidOf('alice'), B: pidOf('bob') }, bob: bobMap } },
    ];
    for (const v of variants) {
      const pauseCp = JSON.parse(JSON.stringify({
        ...phase1cp,
        pending: {
          phase: 'phase2',
          responses: {
            'phase2:alice': { ok: true, text: 'not json at all' },
            'phase2:bob': { ok: true, text: bobBallot },
          },
          labelMaps: v.labelMaps,
        },
      })) as Checkpoint;
      const mocks = freshMocks();
      const resumed = await deliberateV2(TOPIC, e2eConfig(), {
        createProvider: (id) => mocks[id],
        resumeFrom: pauseCp,
        checkpointJobId: 'maptest',
        pendingHolder: { current: undefined },
      });
      // Alice's saved text must NOT be reinterpreted under a fresh
      // shuffle: her ballot is re-issued, bob's is restored.
      expect(ballotCalls(mocks.alice).length, `${v.name}: alice re-issued`).toBeGreaterThanOrEqual(1);
      expect(ballotCalls(mocks.bob), `${v.name}: bob restored`).toHaveLength(0);
      expect(resumed.phases.find((p) => p.phase === 'phase2')?.status, `${v.name}: phase2 ok`).toBe('ok');
    }
  }, 30000);

  it('restores a failed ballot as null, equivalent to a fresh failure', async () => {
    // Paused run: alice valid, bob throws (failure null), carol delayed
    // so the holder can be snapshotted mid-phase-2.
    const replyFor = (id: string, own: string, first: string, second: string) =>
      (_i: number, messages: ChatMessage[]): string => {
        const text = messages.map((m) => m.content).join('\n');
        if (text.includes(BALLOT)) return ballotFor(messages, own, first, second);
        if (text.includes(PROPOSAL)) return phase1[id];
        return 'mock reply';
      };
    const pausedMocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice', { replies: replyFor('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
      bob: new MockProvider('bob', { replies: replyFor('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
      carol: new MockProvider('carol', { replies: replyFor('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
    };
    pausedMocks.bob.chat = async (messages, systemPrompt) => {
      pausedMocks.bob.calls.push({ messages, systemPrompt });
      const text = messages.map((m) => m.content).join('\n');
      if (text.includes(BALLOT)) throw new Error('ballot boom');
      if (text.includes(PROPOSAL)) return phase1.bob;
      return 'mock reply';
    };
    pausedMocks.carol.chat = async (messages, systemPrompt) => {
      pausedMocks.carol.calls.push({ messages, systemPrompt });
      const text = messages.map((m) => m.content).join('\n');
      if (text.includes(BALLOT)) {
        await new Promise((r) => setTimeout(r, 500));
        return ballotFor(messages, 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B');
      }
      if (text.includes(PROPOSAL)) return phase1.carol;
      return 'mock reply';
    };
    const holder: { current: PendingStage | undefined } = { current: undefined };
    let phase1cp: Checkpoint | undefined;
    const runPromise = deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => pausedMocks[id],
      pendingHolder: holder,
      checkpointJobId: 'failnull',
      onCheckpoint: (cp) => {
        if (cp.phase === 'phase1') phase1cp = JSON.parse(JSON.stringify(cp)) as Checkpoint;
      },
    });
    const deadline = Date.now() + 10000;
    while (
      holder.current?.responses?.['phase2:alice'] === undefined ||
      holder.current?.responses?.['phase2:bob'] === undefined
    ) {
      if (Date.now() > deadline) throw new Error('settled ballots never recorded');
      await new Promise((r) => setTimeout(r, 10));
    }
    const pendingSnap = JSON.parse(JSON.stringify(holder.current)) as PendingStage;
    expect(pendingSnap.responses?.['phase2:bob']?.ok).toBe(false);
    await runPromise.catch(() => {});
    expect(phase1cp).toBeDefined();

    // Control: fresh run, bob's ballot throws the same way.
    const controlMocks = freshMocks();
    controlMocks.bob.chat = async (messages, systemPrompt) => {
      controlMocks.bob.calls.push({ messages, systemPrompt });
      const text = messages.map((m) => m.content).join('\n');
      if (text.includes(BALLOT)) throw new Error('ballot boom');
      if (text.includes(PROPOSAL)) return phase1.bob;
      return 'mock reply';
    };
    const control = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => controlMocks[id],
      checkpointJobId: 'failnull-control',
    });

    // Resume: bob's failure is restored, never re-issued; phase 2
    // comes out the same as the fresh-failure control.
    const pauseCp = JSON.parse(JSON.stringify({ ...phase1cp!, pending: pendingSnap })) as Checkpoint;
    const resumeMocks = freshMocks();
    const resumed = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => resumeMocks[id],
      resumeFrom: pauseCp,
      checkpointJobId: 'failnull',
      pendingHolder: { current: undefined },
    });
    expect(ballotCalls(resumeMocks.bob)).toHaveLength(0);
    expect(resumed.phases.find((p) => p.phase === 'phase2')?.status).toBe(
      control.phases.find((p) => p.phase === 'phase2')?.status,
    );
    // Stronger than status equality: the restored failure must produce
    // the same outcome-level parse errors as the fresh failure (same
    // invalid-ballot entry, same later-phase garbage errors). The one
    // deliberate exception: the fresh run's per-attempt diagnostic
    // (`call failed (ballot boom)`) is NOT re-emitted on resume —
    // restore skips meteredCall, and the pending schema keeps only the
    // generic failure marker, not the original attempt text. Outcome
    // errors are regenerated; attempt diagnostics of the paused run
    // are not (same boundary semantics as a crash mid-phase).
    const withoutAttemptErrors = (errs: string[]) => errs.filter((e) => !e.includes(': call failed ('));
    expect(resumed.parseErrors).toEqual(withoutAttemptErrors(control.parseErrors));
  }, 30000);

  it('survives two consecutive pauses with maps intact', async () => {
    const delayedCarolMocks = () => {
      const replyFor = (id: string, own: string, first: string, second: string) =>
        (_i: number, messages: ChatMessage[]): string => {
          const text = messages.map((m) => m.content).join('\n');
          if (text.includes(BALLOT)) return ballotFor(messages, own, first, second);
          if (text.includes(PROPOSAL)) return phase1[id];
          return 'mock reply';
        };
      const mocks: Record<string, MockProvider> = {
        alice: new MockProvider('alice', { replies: replyFor('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
        bob: new MockProvider('bob', { replies: replyFor('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
        carol: new MockProvider('carol', { replies: replyFor('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
      };
      mocks.carol.chat = async (messages, systemPrompt) => {
        mocks.carol.calls.push({ messages, systemPrompt });
        const text = messages.map((m) => m.content).join('\n');
        if (text.includes(BALLOT)) {
          await new Promise((r) => setTimeout(r, 500));
          return ballotFor(messages, 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B');
        }
        if (text.includes(PROPOSAL)) return phase1.carol;
        return 'mock reply';
      };
      return mocks;
    };
    const waitSettled = async (h: { current: PendingStage | undefined }) => {
      const deadline = Date.now() + 10000;
      while (
        h.current?.responses?.['phase2:alice'] === undefined ||
        h.current?.responses?.['phase2:bob'] === undefined
      ) {
        if (Date.now() > deadline) throw new Error('settled ballots never recorded');
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    // Pause 1: fresh run, carol delayed.
    const holder1: { current: PendingStage | undefined } = { current: undefined };
    let phase1cp: Checkpoint | undefined;
    const mocks1 = delayedCarolMocks();
    const run1 = deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks1[id],
      pendingHolder: holder1,
      checkpointJobId: 'doublepause',
      onCheckpoint: (cp) => {
        if (cp.phase === 'phase1') phase1cp = JSON.parse(JSON.stringify(cp)) as Checkpoint;
      },
    });
    await waitSettled(holder1);
    const snap1 = JSON.parse(JSON.stringify(holder1.current)) as PendingStage;
    await run1.catch(() => {});
    expect(phase1cp).toBeDefined();
    // Pause 2: resume 1, carol delayed again; snapshot mid-phase-2.
    const holder2: { current: PendingStage | undefined } = { current: undefined };
    const pauseCp1 = JSON.parse(JSON.stringify({ ...phase1cp!, pending: snap1 })) as Checkpoint;
    const mocks2 = delayedCarolMocks();
    const run2 = deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks2[id],
      resumeFrom: pauseCp1,
      checkpointJobId: 'doublepause',
      pendingHolder: holder2,
    });
    await waitSettled(holder2);
    const snap2 = JSON.parse(JSON.stringify(holder2.current)) as PendingStage;
    expect(Object.keys(snap2.responses ?? {}).sort()).toEqual(['phase2:alice', 'phase2:bob']);
    expect(Object.keys(snap2.labelMaps ?? {}).sort()).toEqual(['alice', 'bob', 'carol']);
    await run2.catch(() => {});
    // Resume 2 (all immediate) restores both, re-issues carol only.
    const pauseCp2 = JSON.parse(JSON.stringify({ ...phase1cp!, pending: snap2 })) as Checkpoint;
    const mocks3 = freshMocks();
    const resumed = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks3[id],
      resumeFrom: pauseCp2,
      checkpointJobId: 'doublepause',
      pendingHolder: { current: undefined },
    });
    expect(ballotCalls(mocks3.alice)).toHaveLength(0);
    expect(ballotCalls(mocks3.bob)).toHaveLength(0);
    expect(ballotCalls(mocks3.carol).length).toBeGreaterThanOrEqual(1);
    expect(resumed.phases.find((p) => p.phase === 'phase2')?.status).toBe('ok');
  }, 30000);
});

describe('v2 phase-2 pending consumption, review-round-2 fixes', () => {
  const freshMocks = (): Record<string, MockProvider> => {
    const replyFor = (id: string, own: string, first: string, second: string) =>
      (_i: number, messages: ChatMessage[]): string => {
        const text = messages.map((m) => m.content).join('\n');
        if (text.includes(BALLOT)) return ballotFor(messages, own, first, second);
        if (text.includes(PROPOSAL)) return phase1[id];
        return 'mock reply';
      };
    return {
      alice: new MockProvider('alice', { replies: replyFor('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
      bob: new MockProvider('bob', { replies: replyFor('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
      carol: new MockProvider('carol', { replies: replyFor('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
    };
  };

  it('suppressed ballot plus delayed re-issue survives a second pause', async () => {
    // Pause 1 (synthetic): alice suppressed (saved text + missing map),
    // bob restored under an invented frozen map.
    const captured = new Map<string, Checkpoint>();
    const capMocks = freshMocks();
    await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => capMocks[id],
      checkpointJobId: 'suppdouble',
      onCheckpoint: (cp) => { captured.set(cp.phase, JSON.parse(JSON.stringify(cp)) as Checkpoint); },
    });
    const phase1cp = captured.get('phase1');
    if (!phase1cp || phase1cp.protocol !== 'v2') throw new Error('no phase1 checkpoint');
    const state = phase1cp.state as { proposals?: { proposal_id: string; author: string }[] };
    const proposals = state.proposals;
    if (!proposals || proposals.length !== 3) throw new Error('phase1 checkpoint carries no 3 proposals');
    const pidOf = (author: string): string => {
      const p = proposals.find((x: { author: string }) => x.author === author);
      if (!p) throw new Error(`no proposal for ${author}`);
      return p.proposal_id;
    };
    const bobMap: Record<string, string> = { A: pidOf('alice'), B: pidOf('bob'), C: pidOf('carol') };
    const bobBallot = json({
      ranked: ['A', 'C'],
      scores: { A: 9, C: 7 },
      reasons: { A: '最符合目标', C: '备选可行' },
      reason: '按目标匹配度排序',
    });
    const pauseCp1 = JSON.parse(JSON.stringify({
      ...phase1cp,
      pending: {
        phase: 'phase2',
        responses: {
          'phase2:alice': { ok: true, text: 'not json at all' },
          'phase2:bob': { ok: true, text: bobBallot },
        },
        labelMaps: { bob: bobMap },
      },
    })) as Checkpoint;
    // Resume 1: alice's re-issued ballot delayed, carol immediate.
    // Snapshot while alice's fresh ballot is still in flight: the
    // holder must NOT contain alice (suppressed copy deleted, fresh
    // not settled) and MUST carry alice's fresh full map.
    const mocks1 = freshMocks();
    mocks1.alice.chat = async (messages, systemPrompt) => {
      mocks1.alice.calls.push({ messages, systemPrompt });
      const text = messages.map((m) => m.content).join('\n');
      if (text.includes(BALLOT)) {
        await new Promise((r) => setTimeout(r, 500));
        return ballotFor(messages, 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C');
      }
      return 'mock reply';
    };
    const holder2: { current: PendingStage | undefined } = { current: undefined };
    const run1 = deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks1[id],
      resumeFrom: pauseCp1,
      checkpointJobId: 'suppdouble',
      pendingHolder: holder2,
    });
    const deadline = Date.now() + 10000;
    while (
      holder2.current?.responses?.['phase2:bob'] === undefined ||
      holder2.current?.responses?.['phase2:carol'] === undefined ||
      holder2.current?.responses?.['phase2:alice'] !== undefined
    ) {
      if (Date.now() > deadline) throw new Error('second-pause window never opened');
      await new Promise((r) => setTimeout(r, 10));
    }
    const snap2 = JSON.parse(JSON.stringify(holder2.current)) as PendingStage;
    expect(Object.keys(snap2.responses ?? {}).sort()).toEqual(['phase2:bob', 'phase2:carol']);
    expect(Object.keys(snap2.labelMaps?.alice ?? {})).toHaveLength(3);
    expect(snap2.labelMaps?.bob).toEqual(bobMap);
    await run1.catch(() => {});
    // Resume 2: alice re-issued under the reused fresh map, bob restored.
    const pauseCp2 = JSON.parse(JSON.stringify({ ...phase1cp, pending: snap2 })) as Checkpoint;
    const mocks2 = freshMocks();
    const resumed = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks2[id],
      resumeFrom: pauseCp2,
      checkpointJobId: 'suppdouble',
      pendingHolder: { current: undefined },
    });
    expect(ballotCalls(mocks2.alice).length).toBeGreaterThanOrEqual(1);
    expect(ballotCalls(mocks2.bob)).toHaveLength(0);
    expect(resumed.phases.find((p) => p.phase === 'phase2')?.status).toBe('ok');
  }, 30000);

  it('resumed run charges only fresh calls and chains audit from the pause digest', async () => {
    // Paused run: alice+bob settle, carol delayed; snapshot mid-phase-2.
    const replyFor = (id: string, own: string, first: string, second: string) =>
      (_i: number, messages: ChatMessage[]): string => {
        const text = messages.map((m) => m.content).join('\n');
        if (text.includes(BALLOT)) return ballotFor(messages, own, first, second);
        if (text.includes(PROPOSAL)) return phase1[id];
        return 'mock reply';
      };
    const pausedMocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice', { replies: replyFor('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
      bob: new MockProvider('bob', { replies: replyFor('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
      carol: new MockProvider('carol', { replies: replyFor('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
    };
    pausedMocks.carol.chat = async (messages, systemPrompt) => {
      pausedMocks.carol.calls.push({ messages, systemPrompt });
      const text = messages.map((m) => m.content).join('\n');
      if (text.includes(BALLOT)) {
        await new Promise((r) => setTimeout(r, 500));
        return ballotFor(messages, 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B');
      }
      if (text.includes(PROPOSAL)) return phase1.carol;
      return 'mock reply';
    };
    const holder: { current: PendingStage | undefined } = { current: undefined };
    let phase1cp: Checkpoint | undefined;
    const runPromise = deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => pausedMocks[id],
      pendingHolder: holder,
      checkpointJobId: 'acctaudit',
      onCheckpoint: (cp) => {
        if (cp.phase === 'phase1') phase1cp = JSON.parse(JSON.stringify(cp)) as Checkpoint;
      },
    });
    const deadline = Date.now() + 10000;
    while (
      holder.current?.responses?.['phase2:alice'] === undefined ||
      holder.current?.responses?.['phase2:bob'] === undefined
    ) {
      if (Date.now() > deadline) throw new Error('settled ballots never recorded');
      await new Promise((r) => setTimeout(r, 10));
    }
    const pendingSnap = JSON.parse(JSON.stringify(holder.current)) as PendingStage;
    await runPromise.catch(() => {});
    expect(phase1cp).toBeDefined();
    const pauseCp = JSON.parse(JSON.stringify({ ...phase1cp!, pending: pendingSnap })) as Checkpoint;
    // Resume with an explicit scheduler seeded from the pause point:
    // restored calls must add zero dispatches, and the audit chain
    // must continue from the pause checkpoint's digest.
    const scheduler = new QuotaScheduler(200, new QuotaLedger(), { initialCallsMade: pauseCp.calls_made });
    const mocks = freshMocks();
    const resumed = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks[id],
      resumeFrom: pauseCp,
      checkpointJobId: 'acctaudit',
      pendingHolder: { current: undefined },
      scheduler,
    });
    expect(ballotCalls(mocks.alice)).toHaveLength(0);
    expect(ballotCalls(mocks.bob)).toHaveLength(0);
    expect(resumed.phases.find((p) => p.phase === 'phase2')?.status).toBe('ok');
    const totalFreshCalls = Object.values(mocks).reduce((n, m) => n + m.calls.length, 0);
    expect(scheduler.callsMade - pauseCp.calls_made).toBe(totalFreshCalls);
    const digest = pauseCp.audit_digest;
    expect(digest).toBeDefined();
    const events = resumed.audit.events;
    expect(events.length).toBeGreaterThan(0);
    expect(events[0].seq).toBe(digest!.count + 1);
    expect(events[0].prev).toBe(digest!.tail);
    for (let i = 1; i < events.length; i++) {
      expect(events[i].seq).toBe(events[i - 1].seq + 1);
      expect(events[i].prev).toBe(events[i - 1].hash);
    }
    expect(resumed.audit.chain_head).toBe(events[events.length - 1].hash);
    // Shape (review round 3): restored ballots' OUTCOME events are
    // re-recorded by phase-2 processing, but restored calls add no
    // ATTEMPT events (restore skips meteredCall); only the fresh
    // ballot attempts. The log is continuous but not a replay of the
    // paused run's interrupted phase — boundary semantics, same as a
    // crash mid-phase (full replayability is the deferred R-19).
    const ofKind = (kind: string, pred: (data: Record<string, unknown>) => boolean) =>
      events.filter((e) => e.kind === kind && pred(e.data));
    expect(ofKind('valid_ballot', (d) => d.voter === 'alice').length).toBeGreaterThanOrEqual(1);
    expect(ofKind('valid_ballot', (d) => d.voter === 'bob').length).toBeGreaterThanOrEqual(1);
    expect(ofKind('attempt_start', (d) => d.what === 'phase2:alice')).toHaveLength(0);
    expect(ofKind('attempt_start', (d) => d.what === 'phase2:bob')).toHaveLength(0);
    expect(ofKind('attempt_start', (d) => d.what === 'phase2:carol').length).toBeGreaterThanOrEqual(1);
  }, 30000);
});
