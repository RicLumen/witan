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
