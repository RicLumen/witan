/**
 * 切片 2：v2 阶段边界续跑（deliberateV2 resumeFrom）。
 *
 * 剧本复用 src/consensus.test.ts 的 3 人 e2e（alice/bob/carol，
 * decider=carol，K_select=1，M=1 host 组装，全员 accept → unanimous）：
 * 先跑一局 golden 捕获 phase1..phase6 全部断点（JSON 往返冻结，
 * 模拟真实 FileCheckpointStore 路径），再从每个边界续跑。
 *
 * 断言分层：
 * - 续跑结果与 golden 结果的关键字段一致（material_hash、行动项）；
 * - 续跑后首次发出的断点 state 与 golden 同阶段断点 state 逐字节一致
 *   （已完成阶段不重跑；仅排除信封的 audit_digest/updated_at，
 *   审计事件含时间戳，tail 本就不可比）；
 * - 审计链跨崩溃连续：首个新事件 seq=前缀 count+1、prev=前缀 tail；
 * - 凭据边界：缺失参与者 / 失效 api_key 在任何调用前拒绝；
 * - 冻结配置：续跑创建 provider 时拿到的是冻结值；
 * - 共享账本：续跑只给新增调用记账，冻结组不变、改后组零记账。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { deliberateV2, type ConsensusOptions } from './protocol.js';
import { MockProvider } from '../providers/mock.js';
import { ResumeRefusedError, validateCheckpoint } from '../deliberation/checkpoint.js';
import { createManifest, issueCallSnapshot } from '../admission/manifest.js';
import type { ChatMessage } from '../providers/types.js';
import type { WitanConfig } from '../config/types.js';
import type { ParticipantConfig } from '../config/types.js';
import type { AIProvider } from '../providers/types.js';
import type { Checkpoint } from '../deliberation/checkpoint.js';
import { QuotaLedger, QuotaScheduler } from '../deliberation/scheduler.js';
import type { QuotaSnapshot } from '../persistence/stores.js';

const TOPIC = '如何降低系统 P99 延迟？';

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

function scripted(handlers: Record<string, (msgs: ChatMessage[]) => string>) {
  return (_callIndex: number, messages: ChatMessage[]) => {
    const text = messages.map((m) => m.content).join('\n');
    for (const [marker, fn] of Object.entries(handlers)) {
      if (text.includes(marker)) return fn(messages);
    }
    throw new Error(`no scripted reply for prompt: ${text.slice(0, 160)}`);
  };
}

function ballotReply(ownTag: string, firstTag: string, secondTag: string) {
  return scripted({
    '[witan-v2:phase-2-ballot]': (messages) => {
      const text = messages.map((m) => m.content).join('\n');
      const labelOf = (tag: string): string => {
        const parts = text.split(/--- (\S+) ---/);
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
    },
  });
}

const advocateReply = (riskId: string) =>
  scripted({
    '[witan-v2:phase-4-advocate]': () =>
      json({
        direction: '缓存优先方案',
        action_items: [
          { id: 'a-01', text: '网关部署本地缓存', owner: 'executor', risk_refs: [] },
          { id: 'a-02', text: '配置 TTL 60s 与穿透保护', owner: 'executor', risk_refs: [riskId] },
        ],
        risk_handling: [{ risk_id: riskId, handling: '布隆过滤器拦截非法 key', linked_actions: ['a-02'] }],
        residual_risks: [],
      }),
  });

const criticPassReply = () =>
  scripted({
    '[witan-v2:phase-4-critic]': () =>
      json({ blocking_unresolved: [], new_risks: [], verdict: 'pass' }),
  });

const confirmAcceptReply = () =>
  scripted({
    '[witan-v2:phase-6-confirm]': () => json({ vote: 'accept', risk_refs: [], new_risks: [], reason: '确认该行动包可执行' }),
  });

/** 确认时报告一个新风险：进 pendingRisks，不进快照（R-15）。 */
const confirmAcceptWithRiskReply = () =>
  scripted({
    '[witan-v2:phase-6-confirm]': () =>
      json({ vote: 'accept', risk_refs: [], new_risks: [{ text: '确认中发现的新风险', severity: 'major' }], reason: '确认该行动包可执行' }),
  });

function combine(...fns: ((i: number, m: ChatMessage[]) => string)[]) {
  return (i: number, m: ChatMessage[]) => {
    for (const fn of fns) {
      try {
        return fn(i, m);
      } catch {
        // 不是这个 handler 的标记，试下一个
      }
    }
    throw new Error('no scripted reply matched');
  };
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

const phase1: Record<string, string> = {
  alice: proposalJson('SUMMARY-A', '缓存优先方案', '缓存穿透导致 DB 过载'),
  bob: proposalJson('SUMMARY-B', '队列削峰方案', '队列堆积延迟增高'),
  carol: proposalJson('SUMMARY-C', '限流降级方案', '限流阈值误伤正常流量'),
};

function makeMocks(): Record<string, MockProvider> {
  return {
    alice: new MockProvider('alice', {
      replies: combine(
        scripted({ '[witan-v2:phase-1-proposal]': () => phase1.alice }),
        ballotReply('SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C'),
        advocateReply('r-p-01-1'),
        criticPassReply(),
        confirmAcceptReply()
      ),
    }),
    bob: new MockProvider('bob', {
      replies: combine(
        scripted({ '[witan-v2:phase-1-proposal]': () => phase1.bob }),
        ballotReply('SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C'),
        advocateReply('r-p-01-1'),
        criticPassReply(),
        confirmAcceptReply()
      ),
    }),
    carol: new MockProvider('carol', {
      replies: combine(
        scripted({ '[witan-v2:phase-1-proposal]': () => phase1.carol }),
        ballotReply('SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B'),
        advocateReply('r-p-01-1'),
        criticPassReply(),
        confirmAcceptReply()
      ),
    }),
  };
}

/** JSON 往返：模拟真实 FileCheckpointStore 的序列化路径。 */
const roundTrip = (cp: Checkpoint): Checkpoint => JSON.parse(JSON.stringify(cp)) as Checkpoint;

describe('v2 阶段边界续跑', () => {
  const goldenCps = new Map<string, Checkpoint>();
  let goldenResult: Awaited<ReturnType<typeof deliberateV2>>;

  beforeAll(async () => {
    const mocks = makeMocks();
    const opts: ConsensusOptions = {
      createProvider: (id) => mocks[id],
      checkpointJobId: 'golden',
      onCheckpoint: (cp) => { goldenCps.set(cp.phase, roundTrip(cp)); },
    };
    goldenResult = await deliberateV2(TOPIC, e2eConfig(), opts);
    expect(goldenResult.status).toBe('completed');
  }, 120000);

  it('golden 局：6 个阶段断点齐全，unanimous', () => {
    expect([...goldenCps.keys()]).toEqual(['phase1', 'phase2', 'phase3', 'phase4', 'phase5', 'phase6']);
    if (goldenResult.status !== 'completed') throw new Error('Expected completed golden result');
    expect(goldenResult.consensus_level).toBe('unanimous');
    expect(goldenResult.action_items).toHaveLength(2);
    expect(goldenResult.stop_reason).toBe('confirmed');
    expect(goldenResult.confirmation?.A).toBe(3);
    expect(goldenResult.confirmation?.W_E).toBe(3);
  });

  it('从 phase1..phase5 任一边界续跑：结果与 golden 一致', async () => {
    if (goldenResult.status !== 'completed') throw new Error('Expected completed golden result');
    for (const phase of ['phase1', 'phase2', 'phase3', 'phase4', 'phase5']) {
      const mocks = makeMocks();
      const result = await deliberateV2(TOPIC, e2eConfig(), {
        createProvider: (id) => mocks[id],
        resumeFrom: goldenCps.get(phase)!,
        checkpointJobId: 'golden',
      });
      expect(result.status).toBe('completed');
      if (result.status !== 'completed') throw new Error(`Expected completed result resuming from ${phase}`);
      expect(result.consensus_level).toBe('unanimous');
      expect(result.action_items).toHaveLength(2);
      expect(result.stop_reason).toBe('confirmed');
      expect(result.material_hash).toBe(goldenResult.material_hash);
      expect(result.action_items).toEqual(goldenResult.action_items);
    }
  }, 180000);

  it('续跑后首次断点 state 与 golden 同阶段断点逐字节一致', async () => {
    // 续跑自 phaseK → 首次发出的是 phaseK+1 断点；其 state 必须与
    // golden 的同阶段 state 完全一致（已完成阶段不重跑、不重算）。
    const pairs: [string, string][] = [
      ['phase1', 'phase2'], ['phase2', 'phase3'], ['phase3', 'phase4'],
      ['phase4', 'phase5'], ['phase5', 'phase6'],
    ];
    for (const [from, next] of pairs) {
      const mocks = makeMocks();
      const emitted: Checkpoint[] = [];
      await deliberateV2(TOPIC, e2eConfig(), {
        createProvider: (id) => mocks[id],
        resumeFrom: goldenCps.get(from)!,
        checkpointJobId: 'golden',
        onCheckpoint: (cp) => { emitted.push(roundTrip(cp)); },
      });
      const resumedNext = emitted.find((c) => c.phase === next);
      expect(resumedNext).toBeDefined();
      const goldenNext = goldenCps.get(next)!;
      expect(resumedNext!.state).toEqual(goldenNext.state);
      expect(resumedNext!.calls_made).toBe(goldenNext.calls_made);
      expect(resumedNext!.frozen_roster).toEqual(goldenNext.frozen_roster);
      expect(resumedNext!.topic).toBe(goldenNext.topic);
      expect(resumedNext!.roles).toEqual(goldenNext.roles);
    }
  }, 180000);

  it('从 phase6 续跑：零新增调用，仅拼装终态', async () => {
    if (goldenResult.status !== 'completed') throw new Error('Expected completed golden result');
    const mocks = makeMocks();
    const phase6 = goldenCps.get('phase6')!;
    const result = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks[id],
      resumeFrom: phase6,
      checkpointJobId: 'golden',
    });
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
    expect(result.status).toBe('completed');
    if (result.status !== 'completed') throw new Error('Expected completed result');
    expect(result.material_hash).toBe(goldenResult.material_hash);
    expect(result.action_items).toEqual(goldenResult.action_items);
    // 拼装 tail 只写 terminal 一条审计事件，且链从前缀续上。
    expect(result.audit.events).toHaveLength(1);
    const ev = result.audit.events[0];
    expect(ev.kind).toBe('terminal');
    expect(ev.seq).toBe(phase6.audit_digest!.count + 1);
    expect(ev.prev).toBe(phase6.audit_digest!.tail);
    expect(result.audit.chain_head).toBe(ev.hash);
  }, 60000);

  it('从 phase6 续跑：非空 pendingRisks 在 tail 并入（不改快照哈希）', async () => {
    // golden 变体：确认轮每人报告一个新风险 → phase6 断点 pendingRisks 非空。
    const riskMocks = makeMocks();
    for (const id of ['alice', 'bob', 'carol']) {
      riskMocks[id] = new MockProvider(id, {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => phase1[id as 'alice' | 'bob' | 'carol'] }),
          ballotReply(
            id === 'alice' ? 'SUMMARY-A' : id === 'bob' ? 'SUMMARY-B' : 'SUMMARY-C',
            id === 'alice' ? 'SUMMARY-B' : 'SUMMARY-A',
            id === 'alice' ? 'SUMMARY-C' : id === 'bob' ? 'SUMMARY-C' : 'SUMMARY-B',
          ),
          advocateReply('r-p-01-1'),
          criticPassReply(),
          confirmAcceptWithRiskReply()
        ),
      });
    }
    let riskCp: Checkpoint | undefined;
    let riskGolden: Awaited<ReturnType<typeof deliberateV2>> | undefined;
    riskGolden = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => riskMocks[id],
      checkpointJobId: 'risk-golden',
      onCheckpoint: (cp) => { if (cp.phase === 'phase6') riskCp = roundTrip(cp); },
    });
    expect(riskGolden.status).toBe('completed');
    expect(riskCp).toBeDefined();
    const pending = (riskCp!.state as unknown as { pendingRisks: { source_risk_id: string }[] }).pendingRisks;
    expect(pending.length).toBeGreaterThan(0);

    const mocks = makeMocks();
    const result = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks[id],
      resumeFrom: riskCp!,
      checkpointJobId: 'risk-golden',
    });
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
    expect(result.status).toBe('completed');
    if (result.status !== 'completed' || riskGolden.status !== 'completed') throw new Error('Expected completed results');
    // 快照未被并入改写：哈希与 golden 一致。
    expect(result.material_hash).toBe(riskGolden.material_hash);
    // tail 先把每条 pending 风险记为附注，再写 terminal。
    const kinds = result.audit.events.map((e) => e.kind);
    expect(kinds).toEqual([...pending.map(() => 'risk_retained_as_note'), 'terminal']);
    const noted = result.audit.events.slice(0, pending.length)
      .map((e) => (e.data as { risk_id: string }).risk_id);
    expect(noted).toEqual(pending.map((p) => p.source_risk_id));
  }, 120000);

  it('降级 roster 续跑：冻结人数（3）小于配置人数（4）仍能完成', async () => {
    // 评审 checklist 的疑问：fresh 的 N0 取配置人数，续跑取冻结人数，
    // 降级时二者不同是否误拒？剩余阶段的调用量只随冻结 roster 伸缩
    // （方向数 ≤ 冻结提案数、确认数 ≤ 冻结选民数），故冻结 N0 恰好
    // 是正确上界；本用例以实证确认。
    const degradedConfig = e2eConfig();
    degradedConfig.participants.dave = { transport: 'mock' };
    degradedConfig.roles.deliberators = ['alice', 'bob', 'carol', 'dave'];
    // 4 人配置的准入上界（T_upper）超默认 205000 预算，与降级无关，
    // 故放宽本用例的预算；冻结 c2 会把该值带进断点。
    degradedConfig.consensus_v2 = { K_select: 1, confirm_window_ms: 5000, budget_cap_tokens: 400000 };
    const goldenMocks = makeMocks();
    (goldenMocks as Record<string, MockProvider>).dave =
      new MockProvider('dave', { available: false });
    let degradedCp: Checkpoint | undefined;
    const golden = await deliberateV2(TOPIC, degradedConfig, {
      createProvider: (id) => goldenMocks[id],
      checkpointJobId: 'degraded-golden',
      onCheckpoint: (cp) => { if (cp.phase === 'phase3') degradedCp = roundTrip(cp); },
    });
    expect(golden.status).toBe('completed');
    expect(degradedCp).toBeDefined();
    expect(degradedCp!.frozen_roster.deliberators).toEqual(['alice', 'bob', 'carol']);

    const mocks = makeMocks();
    const result = await deliberateV2(TOPIC, degradedConfig, {
      createProvider: ((id: string) => {
        if (id === 'dave') throw new Error('degraded participant must not be recreated on resume');
        return mocks[id];
      }) as ConsensusOptions['createProvider'],
      resumeFrom: degradedCp!,
      checkpointJobId: 'degraded-golden',
    });
    expect(result.status).toBe('completed');
    if (result.status !== 'completed' || golden.status !== 'completed') throw new Error('Expected completed results');
    expect(result.material_hash).toBe(golden.material_hash);
  }, 120000);

  it('审计链跨崩溃连续（phase3 与 phase5 续跑）', async () => {
    for (const from of ['phase3', 'phase5']) {
      const mocks = makeMocks();
      const prefix = goldenCps.get(from)!;
      const result = await deliberateV2(TOPIC, e2eConfig(), {
        createProvider: (id) => mocks[id],
        resumeFrom: prefix,
        checkpointJobId: 'golden',
      });
      expect(result.status).toBe('completed');
      if (result.status !== 'completed') throw new Error('Expected completed result');
      const events = result.audit.events;
      expect(events.length).toBeGreaterThan(0);
      expect(events[0].seq).toBe(prefix.audit_digest!.count + 1);
      expect(events[0].prev).toBe(prefix.audit_digest!.tail);
      for (let i = 1; i < events.length; i++) {
        expect(events[i].seq).toBe(events[i - 1].seq + 1);
        expect(events[i].prev).toBe(events[i - 1].hash);
      }
      expect(result.audit.chain_head).toBe(events[events.length - 1].hash);
    }
  }, 120000);

  it('digest 缺失 / 损坏拒绝续跑', async () => {
    const base = goldenCps.get('phase3')!;
    const noDigest = { ...base } as unknown as Record<string, unknown>;
    delete noDigest.audit_digest;
    await expect(deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => makeMocks()[id],
      resumeFrom: noDigest as unknown as Checkpoint,
      checkpointJobId: 'golden',
    })).rejects.toThrow(/audit_digest/);
    const badTail = {
      ...base,
      audit_digest: { count: base.audit_digest!.count, tail: 'zz' },
    } as unknown as Checkpoint;
    await expect(deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => makeMocks()[id],
      resumeFrom: badTail,
      checkpointJobId: 'golden',
    })).rejects.toThrow(/64-hex/);
    const negCount = {
      ...base,
      audit_digest: { count: -1, tail: base.audit_digest!.tail },
    } as unknown as Checkpoint;
    await expect(deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => makeMocks()[id],
      resumeFrom: negCount,
      checkpointJobId: 'golden',
    })).rejects.toThrow(/non-negative integer/);
  }, 60000);

  it('凭据边界：参与者被删，任何调用前拒绝', async () => {
    const mocks = makeMocks();
    const config = e2eConfig();
    delete (config.participants as Record<string, unknown>).bob;
    // Round-2 item 2: resume refusals now throw ResumeRefusedError
    // through deliberateV2 (previously the outer catch converted them
    // to a blocked result, which terminal-settled and DELETED the
    // checkpoint — the very consumption the spec forbids). JobManager's
    // resume catch turns the refusal into a kept checkpoint + retry.
    await expect(deliberateV2(TOPIC, config, {
      createProvider: (id) => mocks[id],
      resumeFrom: goldenCps.get('phase3')!,
      checkpointJobId: 'golden',
    })).rejects.toThrow(ResumeRefusedError);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  }, 60000);

  it('凭据边界：api_key 被清空，任何调用前拒绝', async () => {
    // 含 api_key 的 golden：alice 的 had_credential 为 true。
    const keyMocks = makeMocks();
    const keyConfig = e2eConfig();
    keyConfig.participants.alice = { transport: 'mock', api_key: 'key-1' };
    let keyCp: Checkpoint | undefined;
    await deliberateV2(TOPIC, keyConfig, {
      createProvider: (id) => keyMocks[id],
      checkpointJobId: 'key-golden',
      onCheckpoint: (cp) => { if (cp.phase === 'phase3') keyCp = roundTrip(cp); },
    });
    expect(keyCp).toBeDefined();
    const mocks = makeMocks();
    const resumedConfig = e2eConfig();
    resumedConfig.participants.alice = { transport: 'mock', api_key: '' };
    // Round-2 item 2: same refusal-throws contract as the
    // participant-deleted case above (previously blocked + consumed).
    await expect(deliberateV2(TOPIC, resumedConfig, {
      createProvider: (id) => mocks[id],
      resumeFrom: keyCp!,
      checkpointJobId: 'key-golden',
    })).rejects.toThrow(ResumeRefusedError);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  }, 120000);

  it('phase-start pre-gate refuses before ANY call of the phase is scheduled (round-2 item 2)', async () => {
    // Resume from the phase1 boundary with a phase2 pending carrying
    // frozen docs for two ballot calls: alice's supplier docs mismatch,
    // bob's match. Ballots run concurrently, so per-call gates alone
    // could dispatch bob's ballot before alice's mismatch is found;
    // the phase-start pre-gate must refuse before either dispatches.
    const base = roundTrip(goldenCps.get('phase1')!);
    const manifestA = createManifest([{ name: 'a.md', content: 'hello' }]);
    const manifestB = createManifest([{ name: 'b.md', content: 'world' }]);
    const mutated: Checkpoint = {
      ...base,
      pending: {
        phase: 'phase2',
        responses: {},
        callDocs: {
          'phase2:alice': { manifest: manifestA, snapshot: issueCallSnapshot(manifestA, 'alice', 'phase2', 1000, 0) },
          'phase2:bob': { manifest: manifestB, snapshot: issueCallSnapshot(manifestB, 'bob', 'phase2', 1000, 1) },
        },
      },
    };
    const mocks = makeMocks();
    // Give the mocks restricted-read bindings so the docs gate runs
    // (plain mocks have toolPolicy 'disabled' and skip admission, but
    // the gate keys on the binding, not on admission).
    for (const m of Object.values(mocks)) {
      (m as unknown as { restrictedReadBinding: () => { implementation: string; configHash: string } }).restrictedReadBinding =
        () => ({ implementation: 'mock-restricted', configHash: 'mock-hash' });
    }
    await expect(deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks[id],
      resumeFrom: mutated,
      checkpointJobId: 'golden',
      restrictedReadDocs: (id: string) => (id === 'alice'
        ? [{ name: 'a.md', content: 'DIFFERENT' }]
        : id === 'bob' ? [{ name: 'b.md', content: 'world' }] : undefined),
    })).rejects.toThrow(ResumeRefusedError);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  }, 60000);

  it('refuses resume when the frozen base_url carried embedded auth (round-3 item 2)', async () => {
    const mutated = roundTrip(goldenCps.get('phase3')!);
    mutated.frozen_roster.participants[0] = {
      ...mutated.frozen_roster.participants[0], base_url_auth_stripped: true,
    };
    const mocks = makeMocks();
    await expect(deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks[id],
      resumeFrom: mutated,
      checkpointJobId: 'golden',
    })).rejects.toThrow(ResumeRefusedError);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  }, 60000);

  it('pre-gate derives callers for ids containing colons (round-4 item 1)', async () => {
    // The old regex [^:]+ could not parse 'phase2:org:bob' and fell
    // back to snapshot self-comparison; roster matching must refuse
    // the alice snapshot under org:bob's key before any ballot.
    const base = roundTrip(goldenCps.get('phase1')!);
    base.frozen_roster.participants[1] = { ...base.frozen_roster.participants[1], id: 'org:bob' };
    base.frozen_roster.deliberators[1] = 'org:bob';
    const manifestA = createManifest([{ name: 'a.md', content: 'hello' }]);
    const mutated: Checkpoint = {
      ...base,
      pending: {
        phase: 'phase2',
        responses: {},
        callDocs: {
          'phase2:org:bob': { manifest: manifestA, snapshot: issueCallSnapshot(manifestA, 'alice', 'phase2', 1000, 0) },
        },
      },
    };
    const config = e2eConfig();
    config.participants['org:bob'] = config.participants.bob;
    delete config.participants.bob;
    config.roles.deliberators[1] = 'org:bob';
    const mocks = makeMocks();
    for (const m of Object.values(mocks)) {
      (m as unknown as { restrictedReadBinding: () => { implementation: string; configHash: string } }).restrictedReadBinding =
        () => ({ implementation: 'mock-restricted', configHash: 'mock-hash' });
    }
    await expect(deliberateV2(TOPIC, config, {
      createProvider: (id) => (id === 'org:bob' ? mocks.bob : mocks[id]),
      resumeFrom: mutated,
      checkpointJobId: 'golden',
      restrictedReadDocs: (id: string) => (id === 'alice' ? [{ name: 'a.md', content: 'hello' }] : undefined),
    })).rejects.toThrow(ResumeRefusedError);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  }, 60000);

  it('pre-gate handles a deliberator literally named tiebreak (round-4 item 1)', async () => {
    // 'phase2:tiebreak' used to be excluded as the role call's key,
    // so a tiebreak-named deliberator's ballot bypassed identity
    // pre-verification. The role call is renamed to
    // 'phase2:tiebreak:decider', so the ballot key is unambiguous.
    const base = roundTrip(goldenCps.get('phase1')!);
    base.frozen_roster.participants[1] = { ...base.frozen_roster.participants[1], id: 'tiebreak' };
    base.frozen_roster.deliberators[1] = 'tiebreak';
    const manifestA = createManifest([{ name: 'a.md', content: 'hello' }]);
    const mutated: Checkpoint = {
      ...base,
      pending: {
        phase: 'phase2',
        responses: {},
        callDocs: {
          'phase2:tiebreak': { manifest: manifestA, snapshot: issueCallSnapshot(manifestA, 'alice', 'phase2', 1000, 0) },
        },
      },
    };
    const config = e2eConfig();
    config.participants.tiebreak = config.participants.bob;
    delete config.participants.bob;
    config.roles.deliberators[1] = 'tiebreak';
    const mocks = makeMocks();
    for (const m of Object.values(mocks)) {
      (m as unknown as { restrictedReadBinding: () => { implementation: string; configHash: string } }).restrictedReadBinding =
        () => ({ implementation: 'mock-restricted', configHash: 'mock-hash' });
    }
    await expect(deliberateV2(TOPIC, config, {
      createProvider: (id) => (id === 'tiebreak' ? mocks.bob : mocks[id]),
      resumeFrom: mutated,
      checkpointJobId: 'golden',
      restrictedReadDocs: (id: string) => (id === 'alice' ? [{ name: 'a.md', content: 'hello' }] : undefined),
    })).rejects.toThrow(ResumeRefusedError);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  }, 60000);

  it('validates that old-scheme role keys migrate in the consumed pending copy (round-5 item P1)', async () => {
    const base = roundTrip(goldenCps.get('phase1')!);
    const manifest = createManifest([{ name: 'a.md', content: 'hello' }]);
    base.pending = {
      phase: 'phase2',
      responses: {
        'phase2:tiebreak': { ok: true, text: '{"ordered_ids":[]}' },
        'phase3:gray': { ok: true, text: '{}' },
      },
      callDocs: {
        'phase2:tiebreak': { manifest, snapshot: issueCallSnapshot(manifest, 'carol', 'phase2', 1000, 0) },
        'phase4:d-01:advocate': { manifest, snapshot: issueCallSnapshot(manifest, 'alice', 'phase4', 1000, 1) },
      },
    };
    const validated = validateCheckpoint(base);
    expect(Object.keys(validated.pending!.responses!).sort()).toEqual(['role:phase2:tiebreak', 'role:phase3:gray']);
    expect(Object.keys(validated.pending!.callDocs!).sort()).toEqual(['role:phase2:tiebreak', 'role:phase4:d-01:advocate']);
    // New-scheme keys win over old ones when both are present.
    const both = roundTrip(goldenCps.get('phase1')!);
    both.pending = {
      phase: 'phase2',
      responses: {
        'phase2:tiebreak': { ok: true, text: 'OLD' },
        'role:phase2:tiebreak': { ok: true, text: 'NEW' },
      },
    };
    expect(validateCheckpoint(both).pending!.responses!['role:phase2:tiebreak'].text).toBe('NEW');
    expect(validateCheckpoint(both).pending!.responses!['phase2:tiebreak']).toBeUndefined();
  });

  it('a migrated old select callDocs entry constrains the re-issued select (round-5 item P1)', async () => {
    // Phase-4 golden checkpoint, phase-5 pending with an OLD-scheme
    // select entry. Mismatched supplier docs must refuse at the
    // pre-gate (proving the migrated entry, not a fresh call, binds
    // the re-issue); matching docs let the run complete.
    const manifest = createManifest([{ name: 'a.md', content: 'hello' }]);
    const makeMutated = (): Checkpoint => {
      const base = roundTrip(goldenCps.get('phase4')!);
      base.pending = {
        phase: 'phase5',
        responses: {},
        callDocs: {
          'phase5:decider': { manifest, snapshot: issueCallSnapshot(manifest, 'carol', 'phase5', 1000, 0) },
        },
      };
      return base;
    };
    const bind = (mocks: Record<string, MockProvider>): void => {
      for (const m of Object.values(mocks)) {
        (m as unknown as { restrictedReadBinding: () => { implementation: string; configHash: string } }).restrictedReadBinding =
          () => ({ implementation: 'mock-restricted', configHash: 'mock-hash' });
      }
    };
    const mismatched = makeMocks();
    bind(mismatched);
    await expect(deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mismatched[id],
      resumeFrom: makeMutated(),
      checkpointJobId: 'golden',
      restrictedReadDocs: (id: string) => (id === 'carol' ? [{ name: 'b.md', content: 'different' }] : undefined),
    })).rejects.toThrow(ResumeRefusedError);
    for (const m of Object.values(mismatched)) expect(m.calls.length).toBe(0);
    const matched = makeMocks();
    bind(matched);
    const result = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => matched[id],
      resumeFrom: makeMutated(),
      checkpointJobId: 'golden',
      restrictedReadDocs: (id: string) => (id === 'carol' ? [{ name: 'a.md', content: 'hello' }] : undefined),
    });
    expect(result.status).toBe('completed');
  }, 120000);

  it('pre-gate checks a frozen entry against the what-key caller, not the snapshot itself (round-3 item 1a)', async () => {
    // 'phase2:bob' carrying alice's VALID snapshot: the old pre-gate
    // verified against alice (self-comparison) and passed, letting
    // alice's concurrent ballot dispatch before bob's per-call gate
    // caught the mismatch. The pre-gate must derive bob from the key.
    const base = roundTrip(goldenCps.get('phase1')!);
    const manifestA = createManifest([{ name: 'a.md', content: 'hello' }]);
    const mutated: Checkpoint = {
      ...base,
      pending: {
        phase: 'phase2',
        responses: {},
        callDocs: {
          'phase2:bob': { manifest: manifestA, snapshot: issueCallSnapshot(manifestA, 'alice', 'phase2', 1000, 0) },
        },
      },
    };
    const mocks = makeMocks();
    for (const m of Object.values(mocks)) {
      (m as unknown as { restrictedReadBinding: () => { implementation: string; configHash: string } }).restrictedReadBinding =
        () => ({ implementation: 'mock-restricted', configHash: 'mock-hash' });
    }
    await expect(deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks[id],
      resumeFrom: mutated,
      checkpointJobId: 'golden',
      restrictedReadDocs: (id: string) => (id === 'alice' ? [{ name: 'a.md', content: 'hello' }] : undefined),
    })).rejects.toThrow(ResumeRefusedError);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  }, 60000);

  it('pre-gate verifies suppressed-restored ballots like unsettled entries (round-3 item 1b)', async () => {
    // A restored ballot whose frozen label map is invalid will be
    // suppressed and re-issued fresh — but the pre-gate runs before
    // the labelMaps loop, so it must pre-compute suppression instead
    // of skipping the entry as settled. Without that, bob/carol's
    // concurrent ballots dispatch before alice's per-call gate fires.
    const base = roundTrip(goldenCps.get('phase1')!);
    const manifestA = createManifest([{ name: 'a.md', content: 'hello' }]);
    const mutated: Checkpoint = {
      ...base,
      pending: {
        phase: 'phase2',
        responses: { 'phase2:alice': { ok: true, text: '{"rankings":[]}' } },
        callDocs: {
          'phase2:alice': { manifest: manifestA, snapshot: issueCallSnapshot(manifestA, 'alice', 'phase2', 1000, 0) },
        },
        labelMaps: { alice: { A: 'p-99' } },
      },
    };
    const mocks = makeMocks();
    for (const m of Object.values(mocks)) {
      (m as unknown as { restrictedReadBinding: () => { implementation: string; configHash: string } }).restrictedReadBinding =
        () => ({ implementation: 'mock-restricted', configHash: 'mock-hash' });
    }
    await expect(deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks[id],
      resumeFrom: mutated,
      checkpointJobId: 'golden',
      restrictedReadDocs: (id: string) => (id === 'alice' ? [{ name: 'a.md', content: 'DIFFERENT' }] : undefined),
    })).rejects.toThrow(ResumeRefusedError);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  }, 60000);

  it("'unknown' phase is a legacy wildcard only for empty manifests (round-3 item 5)", async () => {
    // Non-empty manifest + phase rewritten to 'unknown' must refuse
    // (otherwise the stage binding is bypassable by editing one field).
    const base = roundTrip(goldenCps.get('phase1')!);
    const manifestA = createManifest([{ name: 'a.md', content: 'hello' }]);
    const mutated: Checkpoint = {
      ...base,
      pending: {
        phase: 'phase2',
        responses: {},
        callDocs: {
          'phase2:alice': { manifest: manifestA, snapshot: issueCallSnapshot(manifestA, 'alice', 'unknown', 1000, 0) },
        },
      },
    };
    const mocks = makeMocks();
    for (const m of Object.values(mocks)) {
      (m as unknown as { restrictedReadBinding: () => { implementation: string; configHash: string } }).restrictedReadBinding =
        () => ({ implementation: 'mock-restricted', configHash: 'mock-hash' });
    }
    await expect(deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => mocks[id],
      resumeFrom: mutated,
      checkpointJobId: 'golden',
      restrictedReadDocs: (id: string) => (id === 'alice' ? [{ name: 'a.md', content: 'hello' }] : undefined),
    })).rejects.toThrow(ResumeRefusedError);
    // Legacy positive control: empty manifest + 'unknown' still passes
    // the phase check and the resumed run completes.
    const emptyManifest = createManifest([]);
    const legacy: Checkpoint = {
      ...base,
      pending: {
        phase: 'phase2',
        responses: {},
        callDocs: {
          'phase2:alice': { manifest: emptyManifest, snapshot: issueCallSnapshot(emptyManifest, 'alice', 'unknown', 1000, 0) },
        },
      },
    };
    const legacyMocks = makeMocks();
    for (const m of Object.values(legacyMocks)) {
      (m as unknown as { restrictedReadBinding: () => { implementation: string; configHash: string } }).restrictedReadBinding =
        () => ({ implementation: 'mock-restricted', configHash: 'mock-hash' });
    }
    const result = await deliberateV2(TOPIC, e2eConfig(), {
      createProvider: (id) => legacyMocks[id],
      resumeFrom: legacy,
      checkpointJobId: 'golden',
      restrictedReadDocs: (id: string) => (id === 'alice' ? [] : undefined),
    });
    expect(result.status).toBe('completed');
  }, 120000);

  it('冻结配置胜过改后配置（model / quota_group / system_prompt）', async () => {
    const frozenConfig = e2eConfig();
    frozenConfig.participants.alice = {
      transport: 'mock', model: 'frozen-model',
      quota_group: 'g-old', system_prompt: 'frozen-prompt',
    };
    let frozenCp: Checkpoint | undefined;
    const frozenMocks = makeMocks();
    await deliberateV2(TOPIC, frozenConfig, {
      createProvider: (id) => frozenMocks[id],
      checkpointJobId: 'frozen-golden',
      onCheckpoint: (cp) => { if (cp.phase === 'phase3') frozenCp = roundTrip(cp); },
    });
    expect(frozenCp).toBeDefined();
    const changedConfig = e2eConfig();
    changedConfig.participants.alice = {
      transport: 'mock', model: 'changed-model',
      quota_group: 'g-new', system_prompt: 'changed-prompt',
    };
    const mocks = makeMocks();
    const seenCfg: Record<string, ParticipantConfig> = {};
    const capturing = ((id: string, cfg: ParticipantConfig): AIProvider => {
      seenCfg[id] = cfg;
      return mocks[id];
    }) as ConsensusOptions['createProvider'];
    const result = await deliberateV2(TOPIC, changedConfig, {
      createProvider: capturing,
      resumeFrom: frozenCp!,
      checkpointJobId: 'frozen-golden',
    });
    expect(seenCfg.alice.model).toBe('frozen-model');
    expect(seenCfg.alice.quota_group).toBe('g-old');
    expect(seenCfg.alice.system_prompt).toBe('frozen-prompt');
    expect(result.status).toBe('completed');
  }, 120000);

  it('共享账本：续跑只给新增调用记账，冻结组不变、改后组零记账', async () => {
    const saved: QuotaSnapshot[] = [];
    const ledger = new QuotaLedger({
      persistence: { load: () => undefined, save: (s) => { saved.push(s); } },
    });
    const groupConfig = e2eConfig();
    groupConfig.participants.alice = { transport: 'mock', quota_group: 'g-old' };
    const goldenMocks = makeMocks();
    let groupCp: Checkpoint | undefined;
    await deliberateV2(TOPIC, groupConfig, {
      createProvider: (id) => goldenMocks[id],
      checkpointJobId: 'ledger-golden',
      scheduler: new QuotaScheduler(200, ledger),
      onCheckpoint: (cp) => { if (cp.phase === 'phase3') groupCp = roundTrip(cp); },
    });
    expect(groupCp).toBeDefined();
    const goldenG = saved[saved.length - 1].day_counts['group:g-old']?.count ?? 0;
    expect(goldenG).toBeGreaterThan(0);

    const changedConfig = e2eConfig();
    changedConfig.participants.alice = { transport: 'mock', quota_group: 'g-new' };
    const mocks = makeMocks();
    await deliberateV2(TOPIC, changedConfig, {
      createProvider: (id) => mocks[id],
      resumeFrom: groupCp!,
      checkpointJobId: 'ledger-golden',
      scheduler: new QuotaScheduler(200, ledger, { initialCallsMade: groupCp!.calls_made }),
    });
    const final = saved[saved.length - 1];
    // 新增记账 = 续跑局 alice 的实际调用数（phase4+5+6 的 alice 调用），
    // 不含已恢复阶段的调用；改后组 g-new 全程零记账。
    expect(final.day_counts['group:g-old']?.count).toBe(goldenG + mocks.alice.calls.length);
    expect(final.day_counts['group:g-new']).toBeUndefined();
  }, 120000);
});

describe('v2 phase-6 confirm deadline vs caller abort (item 4 slice 3, review round 2)', () => {
  it('confirm deadline is a settled absence: the run resolves, never throws', async () => {
    // Golden mocks reach phase 6 unanimously; here every confirm hangs
    // forever, so the confirm window must turn each one into a settled
    // absence (null) — the deadline path — not into an abort throw.
    // (Contrast: the pending.test.ts abort test throws on caller abort.)
    const mocks = makeMocks();
    for (const m of Object.values(mocks)) {
      const base = m.chat.bind(m);
      m.chat = async (messages, systemPrompt) => {
        const text = messages.map((x) => x.content).join('\n');
        if (text.includes('[witan-v2:phase-6-confirm]')) {
          m.calls.push({ messages, systemPrompt });
          return new Promise<string>(() => {});
        }
        return base(messages, systemPrompt);
      };
    }
    const config = e2eConfig();
    config.consensus_v2 = { K_select: 1, confirm_window_ms: 1000 };
    const result = await deliberateV2(TOPIC, config, {
      createProvider: (id) => mocks[id],
      checkpointJobId: 'confirm-deadline',
    });
    // Resolved, not thrown: deadline is not abort. All confirms absent
    // means no unanimous confirmation (deadlock/partial/blocked), never
    // an abort error. And the run genuinely reached confirm: confirms
    // were called, timed out (deadline entries), and phase6 exists —
    // a pre-confirm exit with one of these statuses would not satisfy
    // these assertions.
    const confirmCalls = Object.values(mocks).flatMap((m) =>
      m.calls.filter((c) => c.messages.map((x) => x.content).join('\n').includes('[witan-v2:phase-6-confirm]')),
    );
    expect(confirmCalls.length).toBeGreaterThanOrEqual(3);
    expect(result.phases.some((p) => p.phase === 'phase6')).toBe(true);
    expect(result.parseErrors.some((e) => e.includes('timed out after 1000ms'))).toBe(true);
    // Per-voter binding, not just a substring somewhere: each voter's
    // first-round confirm timed out (deadline recorded per call key).
    for (const voter of ['alice', 'bob', 'carol']) {
      expect(result.parseErrors.some((e) => e.includes(`phase6:${voter}:r1: timed out after 1000ms`))).toBe(true);
    }
    expect(['partial', 'blocked', 'deadlock']).toContain(result.status);
  }, 120000);
});
