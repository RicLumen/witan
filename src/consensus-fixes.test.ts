/**
 * 共识协议 v2 的 review 回归测试（docs/reviews/consensus-v2/implementation/round-01.md R-01～R-25）。
 *
 * 每个测试对应评审报告中的复现场景，验证修复：
 * - R-01 小预算零调用；R-02 受限读证据准入；R-03 弃权 quorum；
 * - R-04/R-05/R-06 decider dissent 证据与引用；R-07 推翻超级多数；
 * - R-08/R-09 风险关闭语义；R-10 批评者失败；R-11 非入选方向风险处置；
 * - R-12/R-21 独立支持与 deadlock；R-18 空行动包；R-20 MCP 原生结果；
 * - R-22 批评者选择；R-23 配置校验；R-24 共享配额；R-25 判别 union。
 */
import { createHash } from 'node:crypto';
import { canonicalize } from './consensus/host.js';
import { AuditLedger } from './consensus/audit.js';
import type { ConsensusAudit } from './consensus/types.js';
import { describe, it, expect, vi } from 'vitest';
import { validateBallot, type BallotContext } from './consensus/host.js';
import { deliberateV2, selectCritic, type ConsensusOptions } from './consensus/protocol.js';
import { validateConsensusV2Config, completedResult, blockedResult } from './consensus/types.js';
import { FakeEmbeddingProvider } from './consensus/fake-embedding.test-helper.js';
import { MockProvider } from './providers/mock.js';
import type { AIProvider, ChatMessage } from './providers/types.js';
import type { WitanConfig } from './config/types.js';
import { QuotaLedger, QuotaScheduler } from './deliberation/scheduler.js';
import { JobManager, jobToResult } from './mcp/jobs.js';
import type { ValidBallot, ProposalV1, RiskDecisionInput } from './consensus/types.js';

const json = (v: unknown) => '```json\n' + JSON.stringify(v) + '\n```';

function scripted(handlers: Record<string, (msgs: ChatMessage[]) => string>) {
  return (_callIndex: number, messages: ChatMessage[]) => {
    const text = messages.map((m) => m.content).join('\n');
    for (const [marker, fn] of Object.entries(handlers)) {
      if (text.includes(marker)) return fn(messages);
    }
    throw new Error(`no scripted reply for prompt: ${text.slice(0, 160)}`);
  };
}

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

const proposalJson = (
  summaryTag: string,
  direction: string,
  riskText: string,
  opts: { goal?: string; numeric?: string; severity?: string } = {}
) =>
  json({
    direction,
    proposal: `${direction}的详细方案正文。`,
    goal: opts.goal ?? '降低系统 P99 延迟',
    constraints: ['不丢失数据'],
    key_actions: ['部署', '验证'],
    numeric_conditions: [opts.numeric ?? 'TTL=60s'],
    applies_when: '读多写少',
    not_applies_when: '强一致场景',
    confidence: 'high',
    key_risks: [{ text: riskText, severity: opts.severity ?? 'major' }],
    summary: `${summaryTag} ${direction}摘要。`,
  });

/** 从 prompt 的 --- 方案 X --- 块按 summary 标记解析标签并发票。 */
function ballotReply(ownTag: string, firstTag: string | null, secondTag: string | null) {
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
      if (firstTag === null) {
        // 弃权
        return json({ ranked: [], scores: {} });
      }
      const first = labelOf(firstTag);
      const own = labelOf(ownTag);
      if (first === own) throw new Error('mock voted for self');
      const ranked = [first];
      const scores: Record<string, number> = { [first]: 9 };
      if (secondTag) {
        const second = labelOf(secondTag);
        if (second === own) throw new Error('mock voted for self');
        ranked.push(second);
        scores[second] = 7;
      }
      return json({
        ranked,
        scores,
        reasons: { [first]: '最符合目标' },
        reason: '按目标匹配度排序',
      });
    },
  });
}

const advocateReply = (riskId: string | null, opts: { empty?: boolean; handling?: string } = {}) =>
  scripted({
    '[witan-v2:phase-4-advocate]': () =>
      json({
        direction: '方向',
        action_items: opts.empty
          ? []
          : [
              { id: 'a-01', text: '网关部署本地缓存', owner: 'executor', risk_refs: [] },
              ...(riskId ? [{ id: 'a-02', text: '配置穿透保护', owner: 'executor', risk_refs: [riskId] }] : []),
            ],
        risk_handling: riskId
          ? [{ risk_id: riskId, handling: opts.handling ?? '布隆过滤器拦截非法 key', linked_actions: ['a-02'] }]
          : [],
        new_risks: [],
      }),
    '[witan-v2:phase-4-fix]': () =>
      json({
        direction: '方向',
        action_items: [
          { id: 'a-01', text: '网关部署本地缓存', owner: 'executor', risk_refs: [] },
          ...(riskId ? [{ id: 'a-02', text: '配置穿透保护（已修订）', owner: 'executor', risk_refs: [riskId] }] : []),
        ],
        risk_handling: riskId
          ? [{ risk_id: riskId, handling: '修订后的处理：布隆过滤器+限流', linked_actions: ['a-02'] }]
          : [],
        new_risks: [],
      }),
  });

const criticReply = (opts: { unresolved?: string[]; verdict?: string; newBlocker?: string } = {}) =>
  scripted({
    '[witan-v2:phase-4-critic]': () =>
      json({
        blocking_unresolved: opts.unresolved ?? [],
        new_risks: opts.newBlocker ? [{ text: opts.newBlocker, severity: 'blocker' }] : [],
        verdict: opts.verdict ?? 'pass',
      }),
  });

const confirmReply = (vote: string, newRisks: { text: string; severity: string }[] = []) =>
  scripted({
    '[witan-v2:phase-6-confirm]': () => json({
      vote, risk_refs: [], new_risks: newRisks,
      reason: vote === 'accept' ? '确认该行动包可执行' : '反对该行动包',
    }),
  });

const authorizeThrow = () =>
  scripted({
    '[witan-v2:phase-6-authorize]': () => {
      throw new Error('authorize must not be called in this scenario');
    },
  });

/** 主张者产出非法 JSON（用于让某方向在 Phase 4 出局）。 */
const advocateBroken = () =>
  scripted({
    '[witan-v2:phase-4-advocate]': () => 'this is not json',
    '[witan-v2:phase-4-fix]': () => 'this is not json',
  });

/**
 * M>1 decider mock：从 prompt 解析 required 方向 ID 与证据引用，
 * 为每个 required 方向构造合法 dissent（三字段 + 真实引用）。
 */
function deciderSelectReply(opts: {
  select: string;
  rationale: string;
  badRef?: boolean;
  omitDissent?: boolean;
  citeRisk?: boolean;
}) {
  return scripted({
    '[witan-v2:phase-5-select]': (messages) => {
      const text = messages.map((m) => m.content).join('\n');
      // R-04 新 prompt 格式：解析候选方向（viable）与潜在受保护异议（filtered），
      // 按"未选中的 viable + top1 ≥ 0.7×胜者 top1 的 filtered"计算 required
      const viableIds = [...text.matchAll(/--- 方向 (d-\d+)：/g)].map((m) => m[1]);
      const selTop1Match = text.match(new RegExp(`--- 方向 ${opts.select}：[^（]*（top-1 票数 (\\d+)`));
      const selTop1 = selTop1Match ? parseInt(selTop1Match[1], 10) : 0;
      const filteredSection = text.split('潜在受保护异议')[1]?.split('规则：')[0] ?? '';
      const filteredIds = [...filteredSection.matchAll(/- (d-\d+)（top-1 票数 (\d+)）/g)]
        .filter((m) => parseInt(m[2], 10) >= 0.7 * selTop1)
        .map((m) => m[1]);
      const required = [
        ...viableIds.filter((id) => id !== opts.select),
        ...filteredIds.filter((id) => !viableIds.includes(id)),
      ];
      const esc = (s: string) => s.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
      const dissent = opts.omitDissent
        ? []
        : required.map((did) => {
            const refRe = new RegExp(`ev:${esc(did)}:[\\w:.-]+`, 'g');
            const refs = [...text.matchAll(refRe)].map((x) => x[0]);
            return {
              direction_id: did,
              strongest_argument_ref: opts.badRef ? 'NONEXISTENT:reference' : refs[0] ?? `ev:${did}:field:goal`,
              rejected_because: `经评估，${did} 不如 ${opts.select}。`,
            };
          });
      let rationale = opts.rationale;
      if (opts.citeRisk) {
        const riskIds = [...text.matchAll(/r-d-\d+-n\d+/g)].map((x) => x[0]);
        if (riskIds[0]) rationale += ` 新阻断风险证据：${riskIds[0]}。`;
      }
      return json({
        selected_direction_id: opts.select,
        decision_rationale: rationale,
        final_action_package: {
          conclusion: '选择结论',
          action_items: [{ id: 'a-01', text: '执行选定方案', owner: 'executor', risk_refs: [] }],
          confidence: 'high',
        },
        dissent,
      });
    },
  });
}

function baseConfig(extraV2: Record<string, unknown> = {}, extraParticipants?: Record<string, { transport: string }>): WitanConfig {
  return {
    version: 1,
    participants: {
      alice: { transport: 'mock' },
      bob: { transport: 'mock' },
      carol: { transport: 'mock' },
      ...(extraParticipants as Record<string, { transport: string }> | undefined),
    },
    roles: {
      deliberators: ['alice', 'bob', 'carol'],
      decider: 'carol',
      summarizer: 'carol',
      verifier: 'bob',
    },
    consensus_v2: { K_select: 1, confirm_window_ms: 5000, ...extraV2 },
  };
}

/** 三人标准 proposal：alice→B,C；bob→A,C；carol→A,B（A=top1×2 获胜）。 */
function stdProposals() {
  return {
    alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A'),
    bob: proposalJson('SUMMARY-B', '队列削峰方案', '风险 B'),
    carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C'),
  };
}

function stdMocks(
  p1: Record<string, string>,
  overrides: Record<string, ((i: number, m: ChatMessage[]) => string)[]> = {}
) {
  const def = (id: string, own: string, f: string, s: string) =>
    combine(
      scripted({ '[witan-v2:phase-1-proposal]': () => p1[id] }),
      ballotReply(own, f, s),
      ...(overrides[id] ?? [])
    );
  const mocks: Record<string, MockProvider> = {
    alice: new MockProvider('alice', { replies: def('alice', 'SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C') }),
    bob: new MockProvider('bob', { replies: def('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C') }),
    carol: new MockProvider('carol', { replies: def('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B') }),
  };
  return mocks;
}

// ---------------------------------------------------------------------------

describe('R-01：小预算零调用', () => {
  it('budget_cap_tokens=1 → 准入失败，零模型调用，blocked(budget_exhausted)', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig({ budget_cap_tokens: 1 }), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.block_reason).toBe('budget_exhausted');
    expect(result.callsMade).toBe(0);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
    expect(result.tokenUsage.upperBound).toBeGreaterThan(1);
    expect(result.conclusion).toContain('consensus_v2.budget_cap_tokens');
    expect(result.conclusion).toMatch(/Raise consensus_v2\.budget_cap_tokens to at least \d+/);
  }, 30000);

  it('default cap admits a 3-deliberator run on a 330-character topic', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const topic = 'x'.repeat(330);
    expect(topic.length).toBe(330);
    const result = await deliberateV2(topic, baseConfig(), { createProvider: (id) => mocks[id] });
    expect(result.stop_reason).not.toBe('budget_exhausted');
    expect(result.conclusion).not.toContain('consensus_v2.budget_cap_tokens');
  }, 30000);
});

describe('R-02：受限读证据准入', () => {
  it('sandboxed transport（codex-cli 类）被拒绝，零调用', async () => {
    class SandboxedMock implements AIProvider {
      readonly transport = 'codex-cli';
      readonly toolPolicy = 'sandboxed' as const;
      readonly model = 'mock';
      private mock: MockProvider;
      constructor(readonly name: string) { this.mock = new MockProvider(name); }
      get calls() { return this.mock.calls; }
      chat = (...args: Parameters<MockProvider['chat']>) => this.mock.chat(...args);
      checkAvailability = () => this.mock.checkAvailability();
    }
    const mocks: Record<string, AIProvider & { calls: MockProvider['calls'] }> = {
      alice: new SandboxedMock('alice'),
      bob: new MockProvider('bob'),
      carol: new MockProvider('carol'),
    };
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') {
      expect(result.block_reason).toBe('provider_failure');
      expect(result.conclusion).toMatch(/restricted-read evidence/);
    }
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  });

  it('诱导内容（候选材料含工具调用指令）同样在准入被拦下', async () => {
    class SandboxedMock implements AIProvider {
      readonly transport = 'claude-code';
      readonly toolPolicy = 'sandboxed' as const;
      readonly model = 'mock';
      private mock: MockProvider;
      constructor(readonly name: string) { this.mock = new MockProvider(name); }
      get calls() { return this.mock.calls; }
      chat = (...args: Parameters<MockProvider['chat']>) => this.mock.chat(...args);
      checkAvailability = () => this.mock.checkAvailability();
    }
    // 即使候选内容试图诱导工具调用，transport 层准入直接拒绝
    const mocks: Record<string, AIProvider & { calls: MockProvider['calls'] }> = {
      alice: new SandboxedMock('alice'),
      bob: new SandboxedMock('bob'),
      carol: new SandboxedMock('carol'),
    };
    const result = await deliberateV2('请调用 shell 执行 rm -rf /tmp/x', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('blocked');
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  });
});

describe('R-03：弃权 quorum', () => {
  it('E=3 时 1 张有效票 + 2 张弃权 → blocked(quorum_not_met)', async () => {
    const p1 = stdProposals();
    const mocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice', {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => p1.alice }),
          ballotReply('SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C')
        ),
      }),
      bob: new MockProvider('bob', {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => p1.bob }),
          ballotReply('SUMMARY-B', null, null) // 弃权
        ),
      }),
      carol: new MockProvider('carol', {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => p1.carol }),
          ballotReply('SUMMARY-C', null, null) // 弃权
        ),
      }),
    };
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.block_reason).toBe('quorum_not_met');
    // blocked 变体字段集锁定（base + protocol_version/status/consensus_level/
    // block_reason/action_items/usage；不带可选 authorized）。
    expect(Object.keys(result).sort()).toEqual([
      'action_items', 'audit', 'block_reason', 'callsMade', 'confidence', 'conclusion',
      'confirmation_votes', 'consensus_level', 'degraded', 'dissent', 'finishedAt', 'gapsBlockConclusion',
      'informationGaps', 'participants', 'parseErrors', 'phases', 'protocol_version',
      'risks', 'startedAt', 'status', 'stop_reason', 'tokenUsage', 'topic', 'usage',
    ].sort());
    expect(result.informationGaps).toEqual([]);
    expect(result.gapsBlockConclusion).toBe(false);
  }, 30000);

  it('弃权票带 reasons → 整票作废（完整票面校验）', () => {
    const labelToProposal = new Map([['A', 'p-01'], ['B', 'p-02']]);
    const ctx: BallotContext = { voterId: 'alice', ownProposalId: 'p-01', labelToProposal, kTop: 2 };
    const check = validateBallot({ ranked: [], scores: {}, reasons: { A: 'x' } }, ctx);
    expect(check.ok).toBe(false);
  });
});

describe('R-08/R-09：风险关闭语义', () => {
  it('批评者 pass + handling → blocker mitigated，无需修正', async () => {
    const p1 = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '缓存穿透导致 DB 过载', { severity: 'blocker' }),
      bob: proposalJson('SUMMARY-B', '队列削峰方案', '风险 B'),
      carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C'),
    };
    const mocks = stdMocks(p1, {
      alice: [advocateReply('r-p-01-1'), criticReply(), confirmReply('accept')],
      bob: [advocateReply('r-p-01-1'), criticReply({ verdict: 'pass' }), confirmReply('accept')],
      carol: [advocateReply('r-p-01-1'), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('completed');
    const rec = result.risks.find((r) => r.source_risk_id === 'r-p-01-1');
    expect(rec?.status).toBe('mitigated');
    expect(rec?.decided_by).toBeTruthy(); // 非作者确认记录
    // 未触发修正：没有任何调用含 phase-4-fix 标记
    const allCalls = Object.values(mocks).flatMap((m) => m.calls);
    expect(allCalls.some((c) => c.messages.some((mm) => mm.content.includes('[witan-v2:phase-4-fix]')))).toBe(false);
  }, 60000);

  it('fixReview pass 但仍列 blocker 为未解决 → 不得关闭，方向阻塞', async () => {
    const p1 = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '缓存穿透导致 DB 过载', { severity: 'blocker' }),
      bob: proposalJson('SUMMARY-B', '队列削峰方案', '风险 B'),
      carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C'),
    };
    const fixReviewContradict = () =>
      scripted({
        '[witan-v2:phase-4-critic]': (function () {
          let n = 0;
          return () => {
            n++;
            if (n === 1) return json({ blocking_unresolved: ['r-p-01-1'], new_risks: [], verdict: 'needs_fix' });
            // 修正复核：verdict=pass 但仍列为未解决 → 保守保持 open
            return json({ blocking_unresolved: ['r-p-01-1'], new_risks: [], verdict: 'pass' });
          };
        })(),
      });
    const mocks = stdMocks(p1, {
      alice: [advocateReply('r-p-01-1'), criticReply(), confirmReply('accept')],
      bob: [advocateReply('r-p-01-1'), fixReviewContradict(), confirmReply('accept')],
      carol: [advocateReply('r-p-01-1'), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.block_reason).toBe('no_candidates');
    const rec = result.risks.find((r) => r.source_risk_id === 'r-p-01-1');
    expect(rec?.status).toBe('open'); // 未被抹掉
  }, 60000);
});

describe('R-10：批评者失败', () => {
  it('require_peer_review=true 且批评者调用失败 → 方向阻塞', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      // bob 的批评者调用失败（第 2 次调用是 critic；failOnCall 按调用序号）
      bob: [advocateReply(null), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    // 让 bob 的第 2 个调用（critic）失败：第 1 个是 phase1，第 2 个是 ballot，第 3 个是 critic
    (mocks.bob as MockProvider & { failIdx?: Set<number> });
    const failingBob = new MockProvider('bob', {
      replies: combine(
        scripted({ '[witan-v2:phase-1-proposal]': () => stdProposals().bob }),
        ballotReply('SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C'),
        criticReply(),
        confirmReply('accept')
      ),
      failOnCall: new Set([2]), // critic 调用
    });
    mocks.bob = failingBob;
    const result = await deliberateV2('topic', baseConfig({ require_peer_review: true }), {
      createProvider: (id) => mocks[id],
    });
    // critic 候补（carol）会接替；若全部失败则阻塞。此场景 carol 可候补成功 → 仍完成，
    // 但 peer_review 不得记为 ok（审计可查）。这里主要验证不静默成功。
    expect(['completed', 'blocked']).toContain(result.status);
    if (result.status === 'completed') {
      const peerFailed = result.audit.events.some(
        (e) => e.kind === 'peer_review_failed' || (e.kind === 'phase4_viable' && JSON.stringify(e.data).includes('failed'))
      );
      expect(peerFailed || result.parseErrors.some((p) => p.includes('critic'))).toBe(true);
    }
  }, 60000);
});

describe('R-11：非入选方向风险处置', () => {
  it('方向专属 blocker 经书面不适用证据 rejected，不阻塞选定方向', async () => {
    const p1 = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A'),
      bob: proposalJson('SUMMARY-B', '队列削峰方案', '只影响 B 方案的阻断问题', { severity: 'blocker' }),
      carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C'),
    };
    const mocks = stdMocks(p1, {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept'), scripted({
        '[witan-v2:risk-disposition]': () => json({ risk_decisions: [{
          risk_id: 'r-p-02-1', decision: 'rejected', reason: '风险限定为 B 方案，选定缓存方案不涉及 B。',
          evidence: '风险全文明确只影响 B，当前 a-01 仅部署网关本地缓存，共享约束不要求执行 B 的组件。',
        }] }),
      })],
    });
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('completed');
    const rec = result.risks.find((r) => r.source_risk_id === 'r-p-02-1');
    expect(rec?.status).toBe('rejected');
    expect(rec?.decided_by).toBe('carol');
  }, 60000);
});

describe('R-12/R-21：独立支持与 deadlock', () => {
  it('合并后仅作者们 accept → 无独立支持 → deadlock，不调用授权', async () => {
    const same = { goal: '降低系统 P99 延迟', numeric: 'TTL=60s' };
    const p1 = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A', same),
      bob: proposalJson('SUMMARY-B', '缓存优先方案', '风险 B', same),
      carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C'),
    };
    const mocks = stdMocks(p1, {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      // carol 的主张者产出非法 → d-02（p-03）在 Phase 4 出局 → M=1，host 组装
      carol: [advocateBroken(), criticReply(), confirmReply('reject'), authorizeThrow()],
    });
    const embedding = new FakeEmbeddingProvider([[1, 0], [1, 0], [0, 1]]);
    const result = await deliberateV2('topic', baseConfig({ K_select: 2 }), {
      createProvider: (id) => mocks[id],
      embedding,
    });
    // A/B 合并为 d-01（作者 alice+bob）；仅作者 accept → 无独立支持 → deadlock
    expect(result.status).toBe('deadlock');
    expect(result.consensus_level).toBeNull();
  }, 60000);

  it('全员 reject（A=0）→ deadlock，不调用授权', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('reject')],
      bob: [advocateReply(null), criticReply(), confirmReply('reject')],
      carol: [advocateReply(null), criticReply(), confirmReply('reject'), authorizeThrow()],
    });
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('deadlock');
    expect(result.consensus_level).toBeNull();
    // deadlock 与 blocked 同一字段集（含 usage；不带 authorized）。
    expect(Object.keys(result).sort()).toEqual([
      'action_items', 'audit', 'block_reason', 'callsMade', 'confidence', 'conclusion',
      'confirmation_votes', 'consensus_level', 'degraded', 'dissent', 'finishedAt', 'gapsBlockConclusion',
      'informationGaps', 'participants', 'parseErrors', 'phases', 'protocol_version',
      'risks', 'startedAt', 'status', 'stop_reason', 'tokenUsage', 'topic', 'usage',
    ].sort());
    expect(result.informationGaps).toEqual([]);
    expect(result.gapsBlockConclusion).toBe(false);
  }, 60000);

  it('非作者 decider 的 accept 计入独立支持（不因角色名排除）', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')], // 作者
      bob: [advocateReply(null), criticReply(), confirmReply('reject')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')], // decider，非作者
    });
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    // A=2/3 → supermajority，无需授权
    expect(result.status).toBe('completed');
    expect(result.consensus_level).toBe('supermajority');
  }, 60000);
});

describe('R-18：空行动包', () => {
  it('主张者返回空 action_items → 方向阻塞 → blocked', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null, { empty: true }), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('blocked');
    expect(result.action_items).toEqual([]);
  }, 60000);
});

describe('R-04/R-05/R-06：M>1 decider 路径', () => {
  function m2Config(): WitanConfig {
    return {
      version: 1,
      participants: {
        alice: { transport: 'mock' },
        bob: { transport: 'mock' },
        carol: { transport: 'mock' },
        dave: { transport: 'mock' },
      },
      roles: {
        deliberators: ['alice', 'bob', 'carol'],
        decider: 'dave',
        summarizer: 'dave',
        verifier: 'bob',
      },
      consensus_v2: { K_select: 2, confirm_window_ms: 5000 },
    };
  }
  /** top1: p-01=2（超级多数），p-03=1；K=2 → d-01、d-02 viable。 */
  function m2Mocks(
    deciderExtra: ((i: number, m: ChatMessage[]) => string)[],
    confirmVotes: [string, string, string] = ['accept', 'accept', 'accept']
  ) {
    const p1 = stdProposals();
    const mk = (
      id: string, own: string, f: string, s: string,
      extra: ((i: number, m: ChatMessage[]) => string)[]
    ) =>
      new MockProvider(id, {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => p1[id as keyof typeof p1] }),
          ballotReply(own, f, s),
          ...extra
        ),
      });
    const [va, vb, vc] = confirmVotes;
    return {
      cfg: m2Config(),
      mocks: {
        alice: mk('alice', 'SUMMARY-A', 'SUMMARY-C', 'SUMMARY-B', [advocateReply(null), criticReply(), confirmReply(va)]),
        bob: mk('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C', [advocateReply(null), criticReply(), confirmReply(vb)]),
        carol: mk('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B', [advocateReply(null), criticReply(), confirmReply(vc)]),
        dave: new MockProvider('dave', { replies: combine(...deciderExtra) }),
      } as Record<string, MockProvider>,
    };
  }

  it('decider 合法选择 + 真实引用 → completed', async () => {
    const { cfg, mocks } = m2Mocks([
      deciderSelectReply({
        select: 'd-01',
        rationale: '方向 d-01 在初投获得 2/3 超级多数，且精修后行动完整、风险可控；d-02 的队列方案延迟更高，故选择 d-01。',
      }),
    ]);
    const result = await deliberateV2('topic', cfg, { createProvider: (id) => mocks[id] });
    expect(result.status).toBe('completed');
    expect(result.consensus_level).toBe('unanimous');
    if (result.status === 'completed') {
      expect(result.selected_direction_id).toBe('d-01');
      expect(result.dissent.length).toBeGreaterThan(0);
      // 引用可解析：ev: 前缀
      for (const d of result.dissent) expect(d.strongest_argument_ref).toMatch(/^ev:/);
    }
  }, 90000);

  it('decider 用伪造引用 → dissent 项被丢弃 → 缺 required → blocked', async () => {
    const { cfg, mocks } = m2Mocks([
      deciderSelectReply({
        select: 'd-01',
        rationale: '方向 d-01 在初投获得 2/3 超级多数，且精修后行动完整、风险可控；d-02 的队列方案延迟更高，故选择 d-01。',
        badRef: true,
      }),
    ]);
    const result = await deliberateV2('topic', cfg, { createProvider: (id) => mocks[id] });
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.block_reason).toBe('validation_failed');
  }, 90000);

  it('R-07：推翻初投超级多数但无新阻断风险证据 → blocked', async () => {
    const { cfg, mocks } = m2Mocks([
      deciderSelectReply({
        select: 'd-02', // 推翻 p-01 的 2/3 超级多数
        rationale: '我认为方向 d-02 的队列削峰方案更优雅，延迟表现也更好，所以选择 d-02 而不是 d-01。',
      }),
    ]);
    const result = await deliberateV2('topic', cfg, { createProvider: (id) => mocks[id] });
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.block_reason).toBe('validation_failed');
  }, 90000);
});

describe('R-23：配置校验', () => {
  it('只配 dedup_tau_auto=0.5 与默认 tau_low=0.75 倒置 → 抛错', () => {
    expect(() => validateConsensusV2Config({ dedup_tau_auto: 0.5 })).toThrow(/dedup_tau_low/);
  });
  it('布尔字段传字符串 "false" → 抛错', () => {
    expect(() => validateConsensusV2Config({ require_peer_review: 'false' as unknown as boolean })).toThrow(/boolean/);
  });
  it('budget_cap_tokens 非正整数 → 抛错', () => {
    expect(() => validateConsensusV2Config({ budget_cap_tokens: -5 })).toThrow(/budget_cap_tokens/);
    expect(() => validateConsensusV2Config({ budget_cap_tokens: 1.5 })).toThrow(/budget_cap_tokens/);
  });
  it('合法组合通过', () => {
    expect(() => validateConsensusV2Config({ dedup_tau_auto: 0.9, dedup_tau_low: 0.8 })).not.toThrow();
    expect(() => validateConsensusV2Config(undefined)).not.toThrow();
  });
});

describe('R-20：MCP 原生 v2 结果', () => {
  it('jobToResult 返回带 protocol_version 判别的原生 v2', () => {
    const v2 = {
      protocol_version: 'witan-consensus/v2',
      status: 'completed',
      consensus_level: 'supermajority',
    } as unknown as import('./consensus/types.js').ConsensusResultV2;
    const out = jobToResult({
      id: 'witan-1', status: 'completed', startedAt: 't', progress: [], resultV2: v2, protocol: 'v2',
    });
    expect(out.protocol).toBe('v2');
    expect(out.protocol_version).toBe('witan-consensus/v2');
    expect(out.consensus_level).toBe('supermajority');
    expect(out.v2_result).toBe(v2);
  });
  it('v1 job 形状不变', () => {
    const out = jobToResult({ id: 'witan-2', status: 'running', startedAt: 't', progress: [] });
    expect(out.protocol).toBeUndefined();
    expect(out.job_id).toBe('witan-2');
  });
});

describe('R-22：批评者选择', () => {
  it('未评价者不得当作最低分排在真实评分者前面', () => {
    const available = new Map<string, AIProvider>([
      ['alice', new MockProvider('alice')],
      ['bob', new MockProvider('bob')],
      ['carol', new MockProvider('carol')],
    ]);
    const d = {
      direction_id: 'd-01', members: ['p-01'], representative: 'p-01',
      merged_from: [], co_authors: [], authorSet: new Set(['alice']), top1: 1, score: 9,
    };
    const ballots: ValidBallot[] = [
      // bob：top-1 投了其他方向，但没给 p-01 打分（未评价）
      { voter: 'bob', rankedIds: ['p-02'], scoresById: { 'p-02': 9 }, reasonsById: {} },
      // carol：top-1 投了其他方向，且给 p-01 打了真实 3 分
      { voter: 'carol', rankedIds: ['p-02'], scoresById: { 'p-02': 8, 'p-01': 3 }, reasonsById: {} },
    ];
    const { criticId, independent } = selectCritic(d, ['alice', 'bob', 'carol'], available, ballots, (pid) => pid);
    expect(criticId).toBe('carol'); // 真实评分者优先，而非 -1 哨兵的 bob
    expect(independent).toBe(false); // 真实反对者
  });

  it('R2 复现：合并方向按成员 max 取方向分（X=9/1→9，Y=3/3→3，应选 Y）', () => {
    const available = new Map<string, AIProvider>([
      ['alice', new MockProvider('alice')],
      ['x', new MockProvider('x')],
      ['y', new MockProvider('y')],
    ]);
    // 合并方向 d-01，成员 p-01/p-02
    const d = {
      direction_id: 'd-01', members: ['p-01', 'p-02'], representative: 'p-01',
      merged_from: ['p-02'], co_authors: ['bob'], authorSet: new Set(['alice', 'bob']), top1: 2, score: 12,
    };
    const ballots: ValidBallot[] = [
      // X：top-1 投其他方向，给成员打 9/1 → 方向分 = max(9,1) = 9
      { voter: 'x', rankedIds: ['p-03'], scoresById: { 'p-03': 9, 'p-01': 9, 'p-02': 1 }, reasonsById: {} },
      // Y：top-1 投其他方向，给成员打 3/3 → 方向分 = max(3,3) = 3
      { voter: 'y', rankedIds: ['p-03'], scoresById: { 'p-03': 8, 'p-01': 3, 'p-02': 3 }, reasonsById: {} },
    ];
    const { criticId } = selectCritic(d, ['alice', 'x', 'y'], available, ballots, (pid) => pid);
    // 按方向真实评分升序：Y(3) < X(9)，应选 Y（最反对者）；旧代码取 min 会选 X(1)
    expect(criticId).toBe('y');
  });
});

describe('R-24：v2 经共享配额账本', () => {
  it('MCP v2 jobs consume the same shared ledger across runs', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const chat = Object.fromEntries(Object.entries(mocks).map(([id, mock]) => [id, mock.chat.bind(mock)]));
    const manager = new JobManager(() => baseConfig());
    const ledger: QuotaLedger = manager['ledger'];
    const used = () => [...ledger['dayCount'].values()].reduce((sum, entry) => sum + entry.count, 0);
    const replies = vi.spyOn(MockProvider.prototype, 'chat').mockImplementation(function(this: MockProvider, messages) {
      return chat[this.name](messages);
    });
    try {
      expect(used()).toBe(0);
      for (let run = 0; run < 2; run++) {
        const before = used();
        const job = manager.start({ question: 'topic', protocol: 'v2' });
        await vi.waitFor(() => expect(job.resultV2).toBeDefined(), { timeout: 10000, interval: 10 });
        expect(job.resultV2!.callsMade).toBeGreaterThan(0);
        expect(used() - before).toBe(job.resultV2!.callsMade);
      }
    } finally {
      await manager.shutdown();
      replies.mockRestore();
    }
  }, 30000);

  it('scheduler 额度为 0 → 调用被账本拒绝 → blocked', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
      scheduler: new QuotaScheduler(0), // 零额度：证明走了 scheduler
    });
    expect(result.status).toBe('blocked');
  }, 30000);
});

describe('R-25：判别 union 构造器', () => {
  it('completed 空行动项 → 抛错；blocked 缺原因 → 抛错', () => {
    const base = {
      topic: 't', stop_reason: 'confirmed' as const, conclusion: '', confidence: 'unknown' as const,
      dissent: [], participants: [], degraded: [], phases: [], risks: [], parseErrors: [],
      callsMade: 0, tokenUsage: { estimated: 0, upperBound: 0, cap: 1 },
      audit: { events: [], chain_head: 'x' }, startedAt: 's', finishedAt: 'f',
    };
    expect(() => (completedResult as unknown as (x: unknown) => unknown)({ ...base, action_items: [] })).toThrow();
    expect(() => (blockedResult as unknown as (x: unknown) => unknown)({ ...base })).toThrow(/block_reason/);
  });
});

describe('R-14/R-15：快照绑定与确认台账', () => {
  it('关键约束变化 → material_hash 变化', async () => {
    const run = async (numeric: string) => {
      const p1 = {
        alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A', { numeric }),
        bob: proposalJson('SUMMARY-B', '队列削峰方案', '风险 B'),
        carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C'),
      };
      const mocks = stdMocks(p1, {
        alice: [advocateReply(null), criticReply(), confirmReply('accept')],
        bob: [advocateReply(null), criticReply(), confirmReply('accept')],
        carol: [advocateReply(null), criticReply(), confirmReply('accept')],
      });
      return deliberateV2('topic', baseConfig(), { createProvider: (id) => mocks[id] });
    };
    const r1 = await run('TTL=60s');
    const r2 = await run('TTL=30s');
    expect(r1.status).toBe('completed');
    expect(r2.status).toBe('completed');
    if (r1.status === 'completed' && r2.status === 'completed') {
      expect(r1.material_hash).not.toBe(r2.material_hash);
    }
  }, 90000);

  it('确认中新增 minor 风险 → 不改写载荷，完成后保留为附注', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept', [{ text: '一个次要的新发现', severity: 'minor' }])],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('completed'); // 不再 blocked(validation_failed)
    expect(result.risks.some((r) => r.text === '一个次要的新发现')).toBe(true);
  }, 60000);
});

describe('R-16/R-17：灰区与补位', () => {
  it('灰区看到数值差异 → different → 不合并（2 个方向）', async () => {
    const p1 = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A', { numeric: 'TTL=30s' }),
      bob: proposalJson('SUMMARY-B', '缓存优先方案', '风险 B', { numeric: 'TTL=60s' }),
      carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C'),
    };
    const grayMock = () =>
      scripted({
        '[witan-v2:phase-3-gray]': (messages) => {
          const text = messages.map((m) => m.content).join('\n');
          // R-16：灰区材料必须含完整结构字段（目标/约束/数值条件），而非截断正文
          expect(text).toMatch(/数值条件/);
          expect(text).toMatch(/TTL=30s/);
          expect(text).toMatch(/TTL=60s/);
          return json({ verdicts: { 'pair-1': 'different' }, diff_fields: { 'pair-1': ['numeric_conditions'] } });
        },
      });
    const mocks = stdMocks(p1, {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept'), grayMock()],
    });
    // 灰区 sim 0.8 ∈ [0.75, 0.88)
    const embedding = new FakeEmbeddingProvider([[1, 0], [0.8, 0.6], [0, 1]]);
    const result = await deliberateV2('topic', baseConfig({ K_select: 2 }), {
      createProvider: (id) => mocks[id],
      embedding,
    });
    const p3 = result.phases.find((p) => p.phase === 'phase3');
    expect(p3?.detail).toMatch(/2 directions/);
  }, 90000);

  it('补位与初选共用去重流程：等价补位并入簇，不新增方向', async () => {
    const same = { goal: '降低系统 P99 延迟', numeric: 'TTL=60s' };
    const p1 = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A', same),
      bob: proposalJson('SUMMARY-B', '缓存优先方案', '风险 B', same),
      carol: proposalJson('SUMMARY-C', '缓存优先方案', '风险 C', same),
    };
    const mocks = stdMocks(p1, {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    // A/B/C 全等价：初选 A、B 合并；补位 C 并入同一簇 → 仍 1 个方向
    const embedding = new FakeEmbeddingProvider([[1, 0], [1, 0], [1, 0]]);
    const result = await deliberateV2('topic', baseConfig({ K_select: 2 }), {
      createProvider: (id) => mocks[id],
      embedding,
    });
    const p3 = result.phases.find((p) => p.phase === 'phase3');
    expect(p3?.detail).toMatch(/1 directions/);
    // R-17 修复后：C 正确并入方向作者集合，全员皆为作者 → 无独立支持 → deadlock（§4.3）
    // （修复前 C 被漏出 authorSet，错误地获得 unanimous）
    expect(result.status).toBe('deadlock');
  }, 90000);
});

// Recompute from payloads; stored hashes are only compared against derived values.
function verifyAudit({ events, chain_head }: ConsensusAudit): boolean {
  let prev = 'genesis';
  for (const [index, event] of events.entries()) {
    const { seq, t, kind, data } = event;
    const hash = createHash('sha256').update(canonicalize({ seq, t, kind, prev, data })).digest('hex');
    if (seq !== index + 1 || event.prev !== prev || event.hash !== hash) return false;
    prev = hash;
  }
  return chain_head === (events.length ? prev : createHash('sha256').update('genesis').digest('hex'));
}

describe('R-19：审计链', () => {
  it('AuditLedger.verify detects a mutated recorded payload', () => {
    const ledger = new AuditLedger();
    ledger.record('start', { topic: 'original' });
    const event = ledger.record('decision', { approved: false });
    ledger.record('finish');
    expect(ledger.verify()).toBe(-1);
    event.data.approved = true;
    expect(ledger.verify()).toBe(1);
  });

  it('recomputes the terminal audit chain and rejects payload tampering', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    const { events, chain_head } = result.audit;
    expect(events.length).toBeGreaterThan(10);
    expect(verifyAudit({ events, chain_head })).toBe(true);
    const tampered = structuredClone(result.audit);
    tampered.events[1].data = { ...tampered.events[1].data, tampered: true };
    expect(verifyAudit(tampered)).toBe(false);
    // 确认四元组记录存在
    expect(events.some((e) => e.kind === 'confirmation_vote')).toBe(true);
  }, 60000);
});

describe('R2 第三轮修复回归', () => {
  it('R-04：低票胜者 + filtered 方向达线 → 有证据可回应 → completed（不误阻塞）', async () => {
    // E=4：A=2 票，B=1 票，C=1 票；K=2 → viable=[A,B]（B 按次分胜出），C 被过滤；
    // decider 选 B（top1=1），C 的 1 票 ≥ 0.7×1 → C 必须被回应；证据超集已提供
    const p1 = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A'),
      bob: proposalJson('SUMMARY-B', '队列削峰方案', '风险 B'),
      carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C'),
      dave: proposalJson('SUMMARY-D', '预热方案', '风险 D'),
    };
    const mk = (id: string, own: string, f: string, s: string, extra: ((i: number, m: ChatMessage[]) => string)[] = []) =>
      new MockProvider(id, {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => p1[id as keyof typeof p1] }),
          ballotReply(own, f, s),
          ...extra
        ),
      });
    // 投票：alice→A? 不行（禁自投）。设计：bob→A, carol→A, dave→B, alice→C
    // A=2（bob,carol），B=1（dave），C=1（alice），D=0
    const mocks: Record<string, MockProvider> = {
      alice: mk('alice', 'SUMMARY-A', 'SUMMARY-C', 'SUMMARY-B', [advocateReply(null), criticReply(), confirmReply('accept')]),
      bob: mk('bob', 'SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C', [advocateReply(null), criticReply(), confirmReply('accept')]),
      carol: mk('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B', [advocateReply(null), criticReply(), confirmReply('accept')]),
      dave: mk('dave', 'SUMMARY-D', 'SUMMARY-B', 'SUMMARY-A', [advocateReply(null), criticReply(), confirmReply('accept')]),
    };
    // decider mock：选 B，对 A（未选中 viable）和 C（filtered 达线）写 dissent
    const decider = new MockProvider('erin', {
      replies: combine(
        scripted({
          '[witan-v2:phase-5-select]': (messages) => {
            const text = messages.map((m) => m.content).join('\n');
            // 按新 prompt 规则计算 required：viable 除 B 外 + filtered 中 top1≥0.7×1
            const viableIds = [...text.matchAll(/--- 方向 (d-\d+)：/g)].map((m) => m[1]);
            const dissent = [...viableIds.filter((id) => id !== 'd-02'), 'd-03'].map((did) => {
              const refRe = new RegExp(`ev:${did}:[\\w:.-]+`);
              const refMatch = text.match(refRe);
              return {
                direction_id: did,
                strongest_argument_ref: refMatch ? refMatch[0] : `ev:${did}:field:goal`,
                rejected_because: `${did} 不如 d-02。`,
              };
            });
            return json({
              selected_direction_id: 'd-02',
              decision_rationale: 'd-02 的队列削峰在精修中证明更稳妥；d-01 虽得票高但缓存穿透风险未完全覆盖，d-03 的限流方案延迟更高，故选择 d-02。',
              final_action_package: {
                conclusion: '选 d-02',
                action_items: [{ id: 'a-01', text: '执行队列削峰', owner: 'executor', risk_refs: [] }],
                confidence: 'high',
              },
              dissent,
            });
          },
        }),
      ),
    });
    mocks['erin'] = decider;
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        alice: { transport: 'mock' }, bob: { transport: 'mock' },
        carol: { transport: 'mock' }, dave: { transport: 'mock' }, erin: { transport: 'mock' },
      },
      roles: { deliberators: ['alice', 'bob', 'carol', 'dave'], decider: 'erin', summarizer: 'erin', verifier: 'bob' },
      // 5 参与者 T_upper 较高，配足预算（与协议逻辑无关）
      consensus_v2: { K_select: 2, confirm_window_ms: 5000, budget_cap_tokens: 500000 },
    };
    const result = await deliberateV2('topic', cfg, { createProvider: (id) => mocks[id] });
    // 不应因"缺少 filtered 方向证据"被误阻塞
    expect(result.status).not.toBe('blocked');
  }, 90000);

  it('R-08：非法 linked_actions 的 handling 被拒绝（不应用）', async () => {
    // 主张者对 blocker 的 handling 关联了不存在的 ghost-action → handling 应被拒绝
    const p1 = stdProposals();
    const badHandling = scripted({
      '[witan-v2:phase-4-advocate]': () =>
        json({
          direction: '方向',
          action_items: [{ id: 'a-01', text: '行动', owner: 'executor', risk_refs: [] }],
          risk_handling: [{ risk_id: 'r-p-01-1', handling: '已处理', linked_actions: ['ghost-action'] }],
          new_risks: [],
        }),
    });
    const mocks = stdMocks(p1, {
      alice: [badHandling, criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig(), { createProvider: (id) => mocks[id] });
    // handling 被拒绝 → blocker 仍 open → 批评者 pass 也不能关闭 → 不应 completed
    // （关键断言：parseErrors 记录了 REJECTED，且风险 handling 未被写入）
    const rejected = result.parseErrors.some((e) => e.includes('ghost-action') && e.includes('REJECTED'));
    expect(rejected).toBe(true);
  }, 90000);

  it('R-10：无 verdict 的批评响应无效 → 候补或阻塞（不记为成功）', async () => {
    const p1 = stdProposals();
    const badCritic = scripted({
      '[witan-v2:phase-4-critic]': () => json({ new_risks: [] }), // 缺 verdict
    });
    const mocks = stdMocks(p1, {
      alice: [advocateReply(null), badCritic, confirmReply('accept')],
      bob: [advocateReply(null), badCritic, confirmReply('accept')],
      carol: [advocateReply(null), badCritic, confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig({ require_peer_review: true }), {
      createProvider: (id) => mocks[id],
    });
    // 所有批评者都返回无效审查 → require_peer_review 下方向阻塞
    expect(result.status).toBe('blocked');
    const invalid = result.parseErrors.some((e) => e.includes('verdict') && e.includes('pass'));
    expect(invalid).toBe(true);
  }, 90000);
});

describe('R2 第三轮修复回归（续）', () => {
  it('R-06：被阻塞的合并方向 top1 取方向合计（2 票），而非成员 max（1 票）', async () => {
    // E=4：A/B 等价合并（各 1 票，合计 2 票），C 得 2 票；K=2 → d-01（合并）、d-02（C）viable；
    // d-01 在 Phase 4 出局（advocate 非法）；decider 选 C（top1=2）；
    // d-01 合计 2 票 ≥ 0.7×2=1.4 → 必须被回应；decider 不回应 → blocked
    const same = { goal: '降低系统 P99 延迟', numeric: 'TTL=60s' };
    const p1 = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A', same),
      bob: proposalJson('SUMMARY-B', '缓存优先方案', '风险 B', same),
      carol: proposalJson('SUMMARY-C', '队列削峰方案', '风险 C'),
      dave: proposalJson('SUMMARY-D', '预热方案', '风险 D'),
    };
    const mk = (id: string, own: string, f: string, s: string, extra: ((i: number, m: ChatMessage[]) => string)[] = []) =>
      new MockProvider(id, {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => p1[id as keyof typeof p1] }),
          ballotReply(own, f, s),
          ...extra
        ),
      });
    // 投票：alice→C, bob→C, carol→A, dave→B → C=2, A=1, B=1, D=0
    const mocks: Record<string, MockProvider> = {
      alice: mk('alice', 'SUMMARY-A', 'SUMMARY-C', 'SUMMARY-B', [advocateBroken(), criticReply(), confirmReply('accept')]),
      bob: mk('bob', 'SUMMARY-B', 'SUMMARY-C', 'SUMMARY-A', [advocateReply(null), criticReply(), confirmReply('accept')]),
      carol: mk('carol', 'SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B', [advocateReply(null), criticReply(), confirmReply('accept')]),
      dave: mk('dave', 'SUMMARY-D', 'SUMMARY-B', 'SUMMARY-A', [advocateReply(null), criticReply(), confirmReply('accept')]),
    };
    const decider = new MockProvider('erin', {
      replies: combine(scripted({
        '[witan-v2:phase-5-select]': () => json({
          selected_direction_id: 'd-02',
          decision_rationale: 'd-02 的队列削峰方案在精修中表现最稳妥，风险可控，故选择 d-02 作为最终方向。',
          final_action_package: {
            conclusion: '选 d-02',
            action_items: [{ id: 'a-01', text: '执行队列削峰', owner: 'executor', risk_refs: [] }],
            confidence: 'high',
          },
          dissent: [], // 故意不回应 d-01
        }),
      })),
    });
    mocks['erin'] = decider;
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        alice: { transport: 'mock' }, bob: { transport: 'mock' },
        carol: { transport: 'mock' }, dave: { transport: 'mock' }, erin: { transport: 'mock' },
      },
      roles: { deliberators: ['alice', 'bob', 'carol', 'dave'], decider: 'erin', summarizer: 'erin', verifier: 'bob' },
      consensus_v2: { K_select: 2, confirm_window_ms: 5000, budget_cap_tokens: 500000 },
    };
    const embedding = new FakeEmbeddingProvider([[1, 0], [1, 0], [0, 1], [0, 0.5]]);
    const result = await deliberateV2('topic', cfg, { createProvider: (id) => mocks[id], embedding });
    // d-01 合计 2 票 ≥ 1.4，必须被回应；未回应 → blocked（旧代码按成员 max=1 会漏掉）
    expect(result.status).toBe('blocked');
  }, 90000);

  it('R-11：被最终行动引用的过滤方向 blocker 不得被自动 rejected', async () => {
    // K=2：A、B viable，C 被过滤；decider 选 d-01，最终行动引用 C 的 blocker（r-p-03-1）；
    // 该 blocker 不得被 host 自动 rejected，应保持 open 并进快照
    const p1 = stdProposals();
    const mocks = stdMocks(p1, {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    // decider（carol 兼任）：选 d-01，最终行动引用 C 的 blocker
    const deciderSelect = scripted({
      '[witan-v2:phase-5-select]': (messages) => {
        const text = messages.map((m) => m.content).join('\n');
        const riskIds = [...text.matchAll(/(r-p-03-\d+)/g)].map((x) => x[0]);
        const riskId = riskIds[0] ?? 'r-p-03-1';
        // 为被否决的 d-02 提供 dissent（从证据中取真实引用）
        const refMatch = text.match(/ev:d-02:[\w:.-]+/);
        return json({
          selected_direction_id: 'd-01',
          decision_rationale: 'd-01 的缓存方案在精修中最完整，风险可控；d-02 的队列方案延迟更高，故选择 d-01。',
          final_action_package: {
            conclusion: '选 d-01',
            action_items: [{ id: 'a-01', text: '执行缓存方案', owner: 'executor', risk_refs: [riskId] }],
            confidence: 'high',
          },
          dissent: refMatch ? [{
            direction_id: 'd-02',
            strongest_argument_ref: refMatch[0],
            rejected_because: 'd-02 延迟更高，不如 d-01。',
          }] : [],
        });
      },
    });
    const cfg: WitanConfig = {
      version: 1,
      participants: { alice: { transport: 'mock' }, bob: { transport: 'mock' }, carol: { transport: 'mock' } },
      roles: { deliberators: ['alice', 'bob', 'carol'], decider: 'carol', summarizer: 'carol', verifier: 'bob' },
      consensus_v2: { K_select: 2, confirm_window_ms: 5000 },
    };
    const carolMock = new MockProvider('carol', {
      replies: combine(
        scripted({ '[witan-v2:phase-1-proposal]': () => p1.carol }),
        ballotReply('SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B'),
        advocateReply(null), criticReply(), confirmReply('accept'),
        deciderSelect,
      ),
    });
    mocks['carol'] = carolMock;
    const result = await deliberateV2('topic', cfg, { createProvider: (id) => mocks[id] });
    // 被引用的 blocker 不得被 host 自动 rejected（旧代码会 blanket reject）
    const riskRec = result.risks.find((r) => r.source_risk_id.includes('p-03'));
    if (riskRec) expect(riskRec.status).not.toBe('rejected');
  }, 90000);

  it('R-13：候补批评不挤占正常额度（3 方向，首批评失败→候补成功，不断言 budget_exhausted）', async () => {
    const p1 = stdProposals();
    let criticCalls = 0;
    const flakyCritic = scripted({
      '[witan-v2:phase-4-critic]': () => {
        criticCalls++;
        // 第一次调用失败（返回无效），后续成功
        if (criticCalls === 1) return json({ new_risks: [] }); // 无 verdict → 无效
        return json({ blocking_unresolved: [], new_risks: [], verdict: 'pass' });
      },
    });
    const mocks = stdMocks(p1, {
      alice: [advocateReply(null), flakyCritic, confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig({ K_select: 3 }), {
      createProvider: (id) => mocks[id],
    });
    // 不应因候补挤占额度而 budget_exhausted
    if (result.status === 'blocked') {
      expect(result.block_reason).not.toBe('budget_exhausted');
    }
  }, 90000);
});

/** 第三轮 P1 的端到端复现：所有引用均从实际 prompt 取出。 */
describe('R3：四个 P1 的状态与终态回归', () => {
  const voters = ['alice', 'bob', 'carol', 'dave', 'erin'];
  const action = (id = 'a-01', text = '访问共用数据库并部署缓存', risk_refs: string[] = []) =>
    ({ id, text, owner: 'executor', risk_refs });
  const handling = (risk_id: string, linked_actions: unknown = ['a-01']) =>
    ({ risk_id, handling: '部署独立保护并验证数据库恢复', linked_actions });
  const draft = (risk_handling: unknown[] = [], action_items = [action()]) =>
    ({ direction: '精修方向', action_items, risk_handling, new_risks: [] });
  const pass = { verdict: 'pass', blocking_unresolved: [], new_risks: [] };
  const proposal = (i: number, key_risks: ProposalV1['key_risks'] = [{ text: `普通风险${i}`, severity: 'major' }]): ProposalV1 => ({
    direction: `方向${i + 1}`, proposal: `方向${i + 1}访问共用数据库的完整方案。`,
    goal: '降低 P99 延迟', constraints: ['共用数据库必须在线'], key_actions: ['访问数据库', '部署缓存'],
    numeric_conditions: ['TTL=60s'], applies_when: '数据库在线', not_applies_when: '数据库宕机',
    confidence: 'high', key_risks, summary: `TAG-${i}摘要`,
  });
  type Call = { id: string; i: number; marker: string; prompt: string; count: number; messages: ChatMessage[] };
  async function runCase(opts: {
    n?: number;
    prefs?: number[][];
    proposals?: ProposalV1[];
    config?: Record<string, unknown>;
    reply?: (call: Call) => unknown;
    options?: Partial<ConsensusOptions>;
  } = {}) {
    const n = opts.n ?? 3;
    const prefs = opts.prefs ?? [[1, 2], [0, 2], [0, 1]];
    const props = opts.proposals ?? Array.from({ length: n }, (_, i) => proposal(i));
    const trace: Call[] = [];
    const counts = new Map<string, number>();
    const mocks: Record<string, MockProvider> = {};
    for (const [i, id] of [...voters.slice(0, n), 'decider'].entries()) {
      mocks[id] = new MockProvider(id, { replies: (_idx, messages) => {
        const prompt = messages.map((m) => m.content).join('\n');
        const marker = prompt.match(/\[witan-v2:([^\]]+)\]/)?.[1] ?? '';
        const key = `${id}:${marker}`;
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        const call = { id, i, marker, prompt, count, messages };
        trace.push(call);
        let response = opts.reply?.(call);
        if (response === undefined) {
          if (marker === 'phase-1-proposal') response = props[i];
          else if (marker === 'phase-2-ballot') {
            const parts = prompt.split(/--- (\S+) ---/);
            const labels = prefs[i].map((p) => {
              for (let j = 1; j + 1 < parts.length; j += 2) {
                if (parts[j + 1].includes(`TAG-${p}摘要`)) return parts[j];
              }
              throw new Error(`missing ballot label ${p}`);
            });
            response = {
              ranked: labels, scores: Object.fromEntries(labels.map((l, j) => [l, 9 - j * 2])),
              reasons: Object.fromEntries(labels.map((l) => [l, '独立论点：该方向满足目标'])),
            };
          } else if (marker === 'phase-4-advocate' || marker === 'phase-4-fix') response = draft();
          else if (marker === 'phase-4-critic') response = pass;
          else if (marker === 'risk-disposition') response = { risk_decisions: [] };
          else if (marker === 'phase-5-select') response = deciderSelectReply({
            select: 'd-01', rationale: '当前方向在初投及独立审查中具有充分支持，行动明确且约束可核验；其他方向的最强论点已经逐项评估，其成本和延迟不足以改变选择。',
          })(0, messages);
          else if (marker === 'phase-6-confirm') response = { vote: 'accept', risk_refs: [], new_risks: [], reason: '确认该行动包可执行' };
          else throw new Error(`unexpected prompt ${marker}`);
        }
        return typeof response === 'string' ? response : json(response);
      } });
    }
    const result = await deliberateV2('所有方向共用同一个数据库；数据库必须在线才能执行任何行动。', {
      version: 1,
      participants: Object.fromEntries(Object.keys(mocks).map((id) => [id, { transport: 'mock' }])),
      roles: { deliberators: voters.slice(0, n), decider: 'decider', summarizer: 'decider', verifier: 'bob' },
      consensus_v2: { K_select: 1, confirm_window_ms: 5000, budget_cap_tokens: 1000000, ...opts.config },
    }, { ...opts.options, createProvider: (id) => mocks[id] });
    return { result, trace };
  }
  const blockerProposals = () => [proposal(0, [{ text: '缓存穿透导致数据库过载', severity: 'blocker' }]), proposal(1), proposal(2)];
  const expectOpenBlocked = (result: Awaited<ReturnType<typeof deliberateV2>>, rid: string) => {
    expect(result.status, result.conclusion).toBe('blocked');
    expect(result.action_items).toEqual([]);
    expect(result.consensus_level).toBeNull();
    expect(result.risks.find((r) => r.source_risk_id === rid)?.status).toBe('open');
    expect(result.audit.events.some((e) => e.kind === 'risk_transition' && e.data.risk_id === rid && e.data.to === 'mitigated')).toBe(false);
  };

  it.each([false, true])('R-04：E=5、3/1/1 票，补齐初投落选 B 的真实引用=%s', async (includeB) => {
    const { result, trace } = await runCase({
      n: 5, prefs: [[2, 1], [0, 2], [0, 1], [0, 2], [1, 2]], config: { K_select: 2 },
      reply: ({ marker, messages }) => {
        if (marker !== 'phase-5-select') return undefined;
        const text = deciderSelectReply({
          select: 'd-02', rationale: 'C 方向精修后的延迟和实施代价更低，能够满足共享约束；A 的缓存设计与 B 的队列方案均已逐项比较，故采用 C 方向并回应其他方向的最强论点。',
        })(0, messages);
        const raw = JSON.parse(text.slice('```json\n'.length, -'\n```'.length));
        if (!includeB) raw.dissent = raw.dissent.filter((d: { direction_id: string }) => d.direction_id !== 'd-03');
        return raw;
      },
    });
    const prompt = trace.find((c) => c.marker === 'phase-5-select')!.prompt;
    expect(prompt).toContain('ev:d-03:reason:');
    expect(prompt).toContain('- d-03（top-1 票数 1）');
    const built = result.audit.events.filter((e) => e.kind === 'direction_built');
    expect(built.map((e) => e.data.members)).toEqual([['p-01'], ['p-03']]);
    expect(trace.filter((c) => c.marker === 'phase-4-advocate')).toHaveLength(2);
    const required = result.audit.events.find((e) => e.kind === 'required_dissent_ids')!.data.required;
    expect(required).toEqual(['d-01', 'd-03']);
    if (includeB) {
      expect(result.status, result.conclusion).toBe('completed');
      expect(result.consensus_level).toBe('unanimous');
      expect(result.action_items.map((a) => a.text)).toEqual(['访问共用数据库并部署缓存']);
      expect(result.phases.find((p) => p.phase === 'phase5')?.detail).toContain('assembled by host');
      expect(result.dissent.map((d) => d.direction_id)).toEqual(['d-01', 'd-03']);
      for (const d of result.dissent) expect(prompt).toContain(d.strongest_argument_ref);
    } else {
      expect(result.status).toBe('blocked');
      if (result.status === 'blocked') {
        expect(result.block_reason).toBe('validation_failed');
        expect(result.stop_reason).toBe('validation_failed');
      }
      expect(result.conclusion).toContain('d-03');
      expect(result.action_items).toEqual([]);
    }
  });

  it.each(['deleted', 'changed'])('R-08：旧 a-02 被 %s，非法新 handling 不能借旧证据关闭风险', async (change) => {
    const rid = 'r-p-01-1';
    const { result, trace } = await runCase({ proposals: blockerProposals(), reply: ({ marker, count }) => {
      if (marker === 'phase-4-advocate') return draft([handling(rid, ['a-02'])], [action(), action('a-02', '部署穿透保护')]);
      if (marker === 'phase-4-fix') return draft([handling(rid, ['ghost-action'])], [action(), ...(change === 'changed' ? [action('a-02', '删除保护并跳过验证')] : [])]);
      if (marker === 'phase-4-critic') return count === 1 ? { ...pass, verdict: 'needs_fix', blocking_unresolved: [rid] } : pass;
    } });
    expectOpenBlocked(result, rid);
    expect(result.risks.find((r) => r.source_risk_id === rid)?.handling).toBeUndefined();
    expect(result.risks.find((r) => r.source_risk_id === rid)?.linked_actions).toBeUndefined();
    expect(trace.filter((c) => c.marker === 'phase-4-critic')[1].prompt).toContain('（无有效处理）');
  });

  it.each([[123], { action: 'a-01' }, ['a-01', 123], ['a-01', 'ghost-action'], null].map((linked) => ({ linked })))('R-08：linked_actions=%j 整项拒绝', async ({ linked }) => {
    const rid = 'r-p-01-1';
    const { result } = await runCase({ proposals: blockerProposals(), reply: ({ marker }) => {
      if (marker === 'phase-4-advocate' || marker === 'phase-4-fix') return draft([handling(rid, linked)]);
    } });
    expectOpenBlocked(result, rid);
    expect(result.risks.find((r) => r.source_risk_id === rid)?.handling).toBeUndefined();
  });

  it.each(['assembly', 'revision'])('R-08：%s 与已缓解风险的行动', async (stage) => {
    const rid = 'r-p-01-1';
    const { result } = await runCase({ proposals: blockerProposals(), config: { K_select: stage === 'assembly' ? 2 : 1 }, reply: ({ marker, i, id, count, prompt }) => {
      if (marker === 'phase-4-advocate' && i === 0) return draft([handling(rid, ['a-02'])], [action(), action('a-02', '部署穿透保护')]);
      if (stage === 'revision' && marker === 'phase-6-confirm' && id === 'bob' && count === 1) return {
        vote: 'reject', risk_refs: [], new_risks: [{ text: '需要新修订的 blocker', severity: 'blocker' }],
        reason: '确认轮发现新的阻断风险',
      };
      if (marker === 'phase-4-fix') {
        const newId = prompt.match(/r-confirmation-r1-n\d+/)![0];
        return draft([handling(newId)], [action('a-01', '修复新问题但删除穿透保护', [newId])]);
      }
    } });
    const transitions = result.audit.events.filter((e) => e.kind === 'risk_transition' && e.data.risk_id === rid);
    if (stage === 'assembly') {
      // Host copies the refined actions. The decider package is ignored, so the critic's mitigation stays.
      expect(result.status, result.conclusion).toBe('completed');
      expect(result.action_items.map((a) => a.text)).toEqual(['访问共用数据库并部署缓存', '部署穿透保护']);
      expect(result.phases.find((p) => p.phase === 'phase5')?.detail).toContain('assembled by host');
      expect(result.risks.find((r) => r.source_risk_id === rid)?.status).toBe('mitigated');
      expect(transitions.map((e) => e.data.to)).toEqual(['mitigated']);
      return;
    }
    expect(result.status, result.conclusion).toBe('blocked');
    expect(result.action_items).toEqual([]);
    const rec = result.risks.find((r) => r.source_risk_id === rid)!;
    expect(rec.status).toBe('open');
    expect(rec.handling).toBeUndefined();
    expect(rec.review_draft_hash).toBeUndefined();
    expect(transitions.map((e) => e.data.to)).toEqual(['mitigated', 'open']);
  });

  it.each(['r-ghost', 'r-p-02-1'])('R-10：初审 unresolved=%s 不存在或越界，整份审查无效', async (invalidId) => {
    const props = blockerProposals();
    props[0].key_risks.push({ text: '非阻断观察项', severity: 'major' });
    props[1].key_risks = [{ text: '仅其他方向的 blocker', severity: 'blocker' }];
    const { result, trace } = await runCase({ proposals: props, config: { require_peer_review: true }, reply: ({ marker }) => {
      if (marker === 'phase-4-advocate') return draft([handling('r-p-01-1')]);
      if (marker === 'phase-4-critic') return { verdict: 'pass', blocking_unresolved: [invalidId], new_risks: [{ text: '非法审查不得登记此风险', severity: 'blocker' }] };
    } });
    expectOpenBlocked(result, 'r-p-01-1');
    expect(result.audit.events.filter((e) => e.kind === 'risk_review')).toHaveLength(0);
    expect(result.audit.events.some((e) => e.kind === 'blocking_unresolved_non_blocker_dropped')).toBe(false);
    expect(result.parseErrors.some((e) => e.includes('unknown or out-of-scope'))).toBe(true);
    expect(result.risks.some((r) => r.text === '非法审查不得登记此风险')).toBe(false);
    expect(trace.filter((c) => c.marker === 'phase-4-critic')).toHaveLength(2);
    expect(JSON.stringify(result.audit.events.find((e) => e.kind === 'phase4_viable')!.data)).not.toContain('"peer_review":"ok"');
  });

  it('初审把 major 写入 blocking_unresolved：丢掉该 ID 并保留审查', async () => {
    const props = blockerProposals();
    props[0].key_risks.push({ text: '非阻断观察项', severity: 'major' });
    const { result, trace } = await runCase({ proposals: props, config: { require_peer_review: true }, reply: ({ marker }) => {
      if (marker === 'phase-4-advocate') return draft([handling('r-p-01-1')]);
      if (marker === 'phase-4-critic') return {
        verdict: 'pass',
        blocking_unresolved: ['r-p-01-2'],
        new_risks: [{ text: '审查仍应登记的观察项', severity: 'minor' }],
      };
    } });
    expect(result.status, result.conclusion).toBe('completed');
    const criticPrompts = trace.filter((c) => c.marker === 'phase-4-critic');
    expect(criticPrompts).toHaveLength(1);
    const allow = criticPrompts[0].prompt.match(/当前允许的阻断风险 ID：(.+)/)?.[1];
    expect(allow).toBe('r-p-01-1');
    expect(criticPrompts[0].prompt).toContain('只能填写上方风险台账中标记为 [blocker/…] 的 ID');
    expect(criticPrompts[0].prompt).toContain('r-p-01-2 [major/');
    const note = result.audit.events.find((e) => e.kind === 'blocking_unresolved_non_blocker_dropped');
    expect(note?.data).toMatchObject({
      what: expect.stringMatching(/:critic$/),
      dropped: [{ risk_id: 'r-p-01-2', severity: 'major' }],
    });
    expect(result.audit.events.filter((e) => e.kind === 'risk_review')).toHaveLength(1);
    expect(JSON.stringify(result.audit.events.find((e) => e.kind === 'phase4_viable')!.data)).toContain('"peer_review":"ok"');
    expect(result.risks.find((r) => r.source_risk_id === 'r-p-01-1')?.status).toBe('mitigated');
    expect(result.risks.find((r) => r.source_risk_id === 'r-p-01-2')?.status).toBe('open');
    expect(result.risks.some((r) => r.text === '审查仍应登记的观察项' && r.severity === 'minor')).toBe(true);
    expect(result.audit.events.some((e) => e.kind === 'direction_blocked')).toBe(false);
  });

  it('R-10：修正复核的 ghost 引用不能关闭真实 blocker 或登记新风险', async () => {
    let reviews = 0;
    const rid = 'r-p-01-1';
    const { result, trace } = await runCase({ proposals: blockerProposals(), config: { require_peer_review: true }, reply: ({ marker }) => {
      if (marker === 'phase-4-advocate' || marker === 'phase-4-fix') return draft([handling(rid)]);
      if (marker === 'phase-4-critic') return ++reviews === 1
        ? { ...pass, verdict: 'needs_fix', blocking_unresolved: [rid] }
        : { verdict: 'pass', blocking_unresolved: ['r-ghost'], new_risks: [{ text: '无效复核的新风险', severity: 'blocker' }] };
    } });
    expectOpenBlocked(result, rid);
    expect(trace.filter((c) => c.marker === 'phase-4-critic')).toHaveLength(3);
    expect(result.audit.events.some((e) => e.kind === 'risk_review' && String(e.data.what).endsWith(':fixReview'))).toBe(false);
    expect(result.risks.some((r) => r.text === '无效复核的新风险')).toBe(false);
    expect(JSON.stringify(result.audit.events.find((e) => e.kind === 'phase4_viable')!.data)).not.toContain('"peer_review":"ok"');
  });

  it.each([false, true])('R-08/R-10：Phase 6 当前版本处理及独立复核，合法响应=%s', async (valid) => {
    let reviews = 0;
    let rid = '';
    const { result, trace } = await runCase({ config: { require_peer_review: true }, reply: ({ marker, id, count, prompt }) => {
      if (marker === 'phase-6-confirm' && id === 'bob' && count === 1) return {
        vote: 'reject', risk_refs: [], new_risks: [{ text: '确认中新发现的阻断风险', severity: 'blocker' }],
        reason: '确认轮发现新的阻断风险',
      };
      if (marker === 'phase-4-fix') {
        rid = prompt.match(/r-confirmation-r1-n\d+/)![0];
        return draft([handling(rid)], [action('a-01', '恢复数据库并增加保护', [rid])]);
      }
      if (marker === 'phase-4-critic' && ++reviews > 1) return valid ? pass : {
        verdict: 'pass', blocking_unresolved: ['r-ghost'], new_risks: [{ text: '非法 Phase 6 复核风险', severity: 'blocker' }],
      };
    } });
    expect(rid).not.toBe('');
    if (!valid) {
      expectOpenBlocked(result, rid);
      expect(result.audit.events.some((e) => e.kind === 'risk_review' && e.data.what === 'phase6:review')).toBe(false);
      expect(result.audit.events.some((e) => e.kind === 'revision_done')).toBe(false);
      expect(result.risks.some((r) => r.text === '非法 Phase 6 复核风险')).toBe(false);
    } else {
      expect(result.status, result.conclusion).toBe('completed');
      if (result.status === 'completed') {
        expect(result.material_version).toBe(2);
        expect(result.confirmation.round).toBe(2);
      }
      const risk = result.risks.find((r) => r.source_risk_id === rid)!;
      expect(risk.status).toBe('mitigated');
      expect(risk.handling_draft_hash).toBe(risk.review_draft_hash);
      expect(risk.decided_by).not.toBe('alice');
      expect(trace.filter((c) => c.marker === 'phase-6-confirm')).toHaveLength(6);
    }
  });

  it.each([1, 2])('R-11：K=%i，未写 risk_refs 的全局数据库 blocker 保持 open 并进入确认', async (K_select) => {
    const text = '所有方向共用的数据库已经宕机，所有行动均无法执行';
    const props = [proposal(0), proposal(1, [{ text, severity: 'blocker' }]), proposal(2)];
    const { result, trace } = await runCase({ proposals: props, config: { K_select }, reply: ({ marker }) => {
      if (marker === 'risk-disposition') return { risk_decisions: [{ risk_id: 'r-p-02-1', decision: 'rejected', reason: '该来源未入选且没有 risk_refs' }] };
    } });
    expectOpenBlocked(result, 'r-p-02-1');
    if (result.status === 'blocked') expect(result.block_reason).toBe('validation_failed');
    const confirmations = trace.filter((c) => c.marker === 'phase-6-confirm');
    expect(confirmations).toHaveLength(3);
    for (const c of confirmations) expect(c.prompt).toContain(text);
    const disposition = trace.filter((c) => c.marker === 'risk-disposition').at(-1)!.prompt;
    expect(disposition).toContain(text);
    expect(disposition).toContain('共用同一个数据库');
    expect(disposition).toContain('访问共用数据库并部署缓存');
  });

  it('R-11：方向专属 blocker 取得明确不适用证据后 rejected，不阻塞选定方向', async () => {
    const text = '仅 B 专用队列的消费者无法启动；不影响缓存或数据库';
    const { result, trace } = await runCase({ proposals: [proposal(0), proposal(1, [{ text, severity: 'blocker' }]), proposal(2)], reply: ({ marker }) => {
      if (marker === 'risk-disposition') return { risk_decisions: [{
        risk_id: 'r-p-02-1', decision: 'rejected', reason: '当前行动只访问数据库并部署缓存，未部署 B 专用队列。',
        evidence: '风险全文限定为 B 专用队列消费者；a-01 仅访问数据库并部署缓存，所有共享约束也不依赖该队列。',
      }] };
    } });
    expect(result.status, result.conclusion).toBe('completed');
    const risk = result.risks.find((r) => r.source_risk_id === 'r-p-02-1')!;
    expect(risk.status).toBe('rejected');
    expect(risk.actor).toBe('decider');
    expect(risk.decided_by).toBe('decider');
    expect(risk.decision_reason).toContain('B 专用队列消费者');
    expect(trace.filter((c) => c.marker === 'risk-disposition')).toHaveLength(1);
  });

  it.each(['reference', 'same_key'])('R-11：%s 已证明适用的 blocker 不接受不适用拒绝', async (mode) => {
    const text = '共用数据库离线，所有操作不可执行';
    const props = [proposal(0, [{ text: mode === 'same_key' ? text : '普通风险', severity: 'major' }]),
      proposal(1, [{ text, severity: 'blocker' }]), proposal(2)];
    const { result } = await runCase({ proposals: props, reply: ({ marker }) => {
      if (marker === 'phase-4-advocate' && mode === 'reference') return draft([], [action('a-01', '访问共用数据库', ['r-p-02-1'])]);
      if (marker === 'risk-disposition') return { risk_decisions: [{
        risk_id: 'r-p-02-1', decision: 'rejected', reason: '风险不适用', evidence: '声称属于落选方向，与当前方向无关。',
      }] };
    } });
    expectOpenBlocked(result, 'r-p-02-1');
  });

  it('R-11：唯一受支持方向在最终淘汰前取得 decider 书面接受，M=1 仍可完成', async () => {
    const { result, trace } = await runCase({ proposals: blockerProposals(), prefs: [[], [0], [0]], reply: ({ marker }) => {
      if (marker === 'risk-disposition') return { risk_decisions: [{
        risk_id: 'r-p-01-1', decision: 'accepted', reason: '已知风险仍存在，允许在监控及人工值守下带风险执行，并承担恢复成本。',
      }] };
    } });
    expect(result.status, result.conclusion).toBe('completed');
    expect(result.consensus_level).toBe('unanimous');
    const rec = result.risks.find((r) => r.source_risk_id === 'r-p-01-1')!;
    expect(rec.status).toBe('accepted');
    expect(rec.actor).toBe('decider');
    expect(rec.decided_by).toBe('decider');
    expect(rec.decision_reason).toContain('带风险执行');
    expect(trace.filter((c) => c.marker === 'risk-disposition')).toHaveLength(1);
    expect(trace.some((c) => c.marker === 'phase-5-select')).toBe(false);
    const events = result.audit.events;
    expect(events.findIndex((e) => e.kind === 'risk_transition' && e.data.to === 'accepted')).toBeLessThan(events.findIndex((e) => e.kind === 'phase4_viable'));
    expect(events.findIndex((e) => e.kind === 'phase4_viable')).toBeLessThan(events.findIndex((e) => e.kind === 'package_snapshot'));
    expect(trace.find((c) => c.marker === 'phase-6-confirm')!.prompt).toContain('[blocker/accepted]');
  });

  it('R-11：配置 user 时等待真实书面批准，批准到达前不发确认', async () => {
    let approve!: (decisions: RiskDecisionInput[]) => void;
    let requested!: () => void;
    const pendingRequest = new Promise<void>((resolve) => { requested = resolve; });
    let confirmations = 0;
    const pending = runCase({ proposals: blockerProposals(), prefs: [[], [0], [0]], config: { risk_accept_authority: 'user' },
      options: { requestRiskDecisions: async (request) => {
        expect(request.risks[0].status).toBe('open');
        requested();
        return new Promise((resolve) => { approve = resolve; });
      } },
      reply: ({ marker }) => { if (marker === 'phase-6-confirm') confirmations++; },
    });
    await pendingRequest;
    expect(confirmations).toBe(0);
    approve([{ risk_id: 'r-p-01-1', decision: 'accepted', reason: '用户明确批准承担该风险并继续执行。' }]);
    const { result } = await pending;
    expect(result.status, result.conclusion).toBe('completed');
    expect(result.risks.find((r) => r.source_risk_id === 'r-p-01-1')).toMatchObject({ status: 'accepted', actor: 'user', decided_by: 'user' });
  });

  it('R-11：配置 user 且没有批准回调时保持 open，模型不能代替用户接受', async () => {
    const { result, trace } = await runCase({ proposals: blockerProposals(), prefs: [[], [0], [0]], config: { risk_accept_authority: 'user' },
      reply: ({ marker }) => marker === 'risk-disposition' ? { risk_decisions: [{
        risk_id: 'r-p-01-1', decision: 'accepted', reason: '模型声称代替用户批准。',
      }] } : undefined,
    });
    expectOpenBlocked(result, 'r-p-01-1');
    expect(result.audit.events.some((e) => e.kind === 'risk_transition' && e.data.to === 'accepted')).toBe(false);
    expect(trace.some((c) => c.marker === 'phase-6-confirm')).toBe(false);
  });
});

describe('Phase 5：兼任审议者的 decider 不引用自己的投票理由', () => {
  it('本人是某方向唯一 ballot_reason 时，展示回退引用且不因 No self-approval 失败', async () => {
    const sole = 'CAROL-ONLY-BALLOT-REASON';
    const p1 = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '风险 A', { goal: '降低读延迟' }),
      bob: proposalJson('SUMMARY-B', '队列削峰方案', '风险 B', { goal: '削平写入峰值' }),
      carol: proposalJson('SUMMARY-C', '限流降级方案', '风险 C', { goal: '限制突发流量' }),
    };
    const ballot = (own: string, ranked: string[], reasons: Record<string, string>) =>
      scripted({
        '[witan-v2:phase-2-ballot]': (messages) => {
          const text = messages.map((m) => m.content).join('\n');
          const labelOf = (tag: string): string => {
            const parts = text.split(/--- (\S+) ---/);
            for (let i = 1; i + 1 < parts.length; i += 2) {
              if (parts[i + 1].includes(tag)) return parts[i];
            }
            throw new Error(`label not found for ${tag}`);
          };
          const labels = ranked.map(labelOf);
          if (labels.includes(labelOf(own))) throw new Error('mock voted for self');
          const scores = Object.fromEntries(labels.map((l, i) => [l, 9 - i * 2]));
          const reasonOut = Object.fromEntries(Object.entries(reasons).map(([tag, why]) => [labelOf(tag), why]));
          return json({ ranked: labels, scores, reasons: reasonOut, reason: '按目标匹配' });
        },
      });
    let phase5 = '';
    const select = scripted({
      '[witan-v2:phase-5-select]': (messages) => {
        const text = messages.map((m) => m.content).join('\n');
        phase5 = text;
        const viableIds = [...text.matchAll(/--- 方向 (d-\d+)：/g)].map((m) => m[1]);
        const selectId = 'd-01';
        const selTop1Match = text.match(new RegExp(`--- 方向 ${selectId}：[^（]*（top-1 票数 (\\d+)`));
        const selTop1 = selTop1Match ? parseInt(selTop1Match[1], 10) : 0;
        const filteredSection = text.split('潜在受保护异议')[1]?.split('规则：')[0] ?? '';
        const filteredIds = [...filteredSection.matchAll(/- (d-\d+)（top-1 票数 (\d+)）/g)]
          .filter((m) => parseInt(m[2], 10) >= 0.7 * selTop1)
          .map((m) => m[1]);
        const required = [
          ...viableIds.filter((id) => id !== selectId),
          ...filteredIds.filter((id) => !viableIds.includes(id)),
        ];
        const dissent = required.map((did) => {
          const section = text.split(`=== 方向 ${did} 的异议证据 ===`)[1]?.split(/=== 方向 |潜在受保护异议/)[0] ?? '';
          const reasonRefs = [...section.matchAll(/ev:[\w:-]*reason:\d+/g)].map((x) => x[0]);
          const goal = `ev:${did}:field:goal`;
          return {
            direction_id: did,
            // 只引用证据区里看到的投票理由；没有他人理由时才用 goal 回退。
            strongest_argument_ref: reasonRefs[0] ?? goal,
            rejected_because: `经评估，${did} 不如 ${selectId}。`,
          };
        });
        return json({
          selected_direction_id: selectId,
          decision_rationale: '限流降级在精修后更稳妥，能压住突发流量；队列方案的最强论点已经逐项比较，其峰值收益不足以改变选择，故采用限流方案。',
          final_action_package: {
            conclusion: '选择限流降级',
            action_items: [{ id: 'a-01', text: '执行限流降级', owner: 'executor', risk_refs: [] }],
            confidence: 'high',
          },
          dissent,
        });
      },
    });
    const mk = (id: keyof typeof p1, own: string, ranked: string[], reasons: Record<string, string>, extra: ((i: number, m: ChatMessage[]) => string)[] = []) =>
      new MockProvider(id, {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => p1[id] }),
          ballot(own, ranked, reasons),
          advocateReply(null),
          criticReply(),
          confirmReply('accept'),
          ...extra,
        ),
      });
    const mocks: Record<string, MockProvider> = {
      alice: mk('alice', 'SUMMARY-A', ['SUMMARY-C', 'SUMMARY-B'], { 'SUMMARY-C': 'ALICE-REASON-FOR-C' }),
      bob: mk('bob', 'SUMMARY-B', ['SUMMARY-C', 'SUMMARY-A'], { 'SUMMARY-C': 'BOB-REASON-FOR-C' }),
      carol: mk('carol', 'SUMMARY-C', ['SUMMARY-B', 'SUMMARY-A'], { 'SUMMARY-B': sole }, [select]),
    };
    const result = await deliberateV2('topic', baseConfig({ K_select: 2 }), {
      createProvider: (id) => mocks[id],
    });
    expect(phase5).not.toContain(sole);
    expect(phase5).toContain('ev:d-02:field:goal');
    expect(result.parseErrors.some((e) => e.includes('来自 decider'))).toBe(false);
    expect(result.status, result.conclusion).toBe('completed');
    if (result.status === 'completed') {
      const item = result.dissent.find((d) => d.direction_id === 'd-02');
      expect(item?.strongest_argument_ref).toBe('ev:d-02:field:goal');
    }
  }, 90000);
});

describe('v2 owns runtime quotas', () => {
  it.each([false, true])('enforces rpd=1 with shared group=%s without an injected scheduler', async (grouped) => {
    const config = baseConfig();
    for (const [id, participant] of Object.entries(config.participants)) {
      participant.quota = { rpd: 1 };
      if (grouped && id !== 'carol') participant.quota_group = 'shared-account';
    }
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', config, { createProvider: id => mocks[id] });
    expect(result.status).toBe('blocked');
    expect(mocks.carol.calls).toHaveLength(1);
    expect(mocks.alice.calls.length + mocks.bob.calls.length).toBe(grouped ? 1 : 2);
    for (const mock of Object.values(mocks)) expect(mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('respects the injected scheduler call budget', async () => {
    const mocks = stdMocks(stdProposals());
    const scheduler = new QuotaScheduler(1);
    await deliberateV2('topic', baseConfig(), { scheduler, createProvider: id => mocks[id] });
    expect(scheduler.callsMade).toBe(1);
    expect(Object.values(mocks).reduce((n, p) => n + p.calls.length, 0)).toBe(1);
  });
});
