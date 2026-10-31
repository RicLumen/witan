/**
 * 共识协议 v2 测试：host 纯函数 + mock provider 端到端。
 *
 * 覆盖 docs/protocols/consensus-v2.md 的 R2 验收场景：
 * - 80% top-1 不被总分淘汰（多数保护）
 * - reject 超时不能把支持率从 1/2 洗成 2/3（分母=冻结 E）
 * - A=0 时 decider 授权也不给共识
 * - 合并后一人两票只计一次
 * - 禁自投票面作废
 * - quorum 不足 → blocked
 * - 非法 ballot（ranked/scores 不一致）作废
 */
import { describe, it, expect } from 'vitest';
import {
  aggregateBallots,
  checkQuorum,
  computeConsensusLevel,
  majorityProtected,
  confirmationVoteLines,
  materialHash,
  rankCandidates,
  requiredDissentIds,
  validateBallot,
  type BallotContext,
} from './consensus/host.js';
import type { ValidBallot } from './consensus/types.js';
import { deliberateV2 } from './consensus/protocol.js';
import { MockProvider } from './providers/mock.js';
import type { ChatMessage } from './providers/types.js';
import type { WitanConfig } from './config/types.js';

const ballotCtx = (voterId: string, ownProposalId: string, labels: string[]): BallotContext => {
  const labelToProposal = new Map<string, string>();
  labels.forEach((pid, i) => labelToProposal.set(String.fromCharCode(65 + i), pid));
  return { voterId, ownProposalId, labelToProposal, kTop: 2 };
};

const mkBallot = (voter: string, rankedIds: string[], scoresById: Record<string, number>): ValidBallot => ({
  voter,
  rankedIds,
  scoresById,
  reasonsById: {},
});

describe('多数保护：80% top-1 不被总分淘汰', () => {
  it('top1 严格大于 50% 的方向受保护，即使 score 被反超', () => {
    // 5 张有效票：A 拿 4 张 top-1（80%），B 拿 1 张 top-1 但总分更高
    const ballots = [
      mkBallot('v1', ['p-a'], { 'p-a': 6, 'p-b': 9 }),
      mkBallot('v2', ['p-a'], { 'p-a': 6, 'p-b': 9 }),
      mkBallot('v3', ['p-a'], { 'p-a': 6, 'p-b': 9 }),
      mkBallot('v4', ['p-a'], { 'p-a': 6, 'p-b': 9 }),
      mkBallot('v5', ['p-b'], { 'p-a': 5, 'p-b': 10 }),
    ];
    const ranked = rankCandidates(aggregateBallots(ballots));
    const a = ranked.find((c) => c.proposalId === 'p-a')!;
    const b = ranked.find((c) => c.proposalId === 'p-b')!;
    expect(a.top1).toBe(4);
    expect(b.top1).toBe(1);
    expect(b.score).toBeGreaterThan(a.score); // 总分确实被反超
    const prot = majorityProtected(ranked, 5);
    expect(prot.has('p-a')).toBe(true); // 80% top-1 受保护，不得被挤出 K_eff
    expect(prot.has('p-b')).toBe(false);
  });

  it('恰好 50% 不受保护（严格大于）', () => {
    const ballots = [
      mkBallot('v1', ['p-a'], { 'p-a': 8 }),
      mkBallot('v2', ['p-a'], { 'p-a': 8 }),
      mkBallot('v3', ['p-b'], { 'p-b': 8 }),
      mkBallot('v4', ['p-b'], { 'p-b': 8 }),
    ];
    const ranked = rankCandidates(aggregateBallots(ballots));
    expect(majorityProtected(ranked, 4).size).toBe(0);
  });
});

describe('分母口径：reject 超时不能把支持率从 1/2 洗成 2/3', () => {
  it('分母恒为冻结 E：A=2, W_E=4 时不授予 supermajority', () => {
    // 即使 1 人 reject 超时（缺席），分母仍是冻结的 4，不能洗成 2/3
    const level = computeConsensusLevel({
      acceptWeight: 2,
      frozenWeight: 4,
      independentSupport: true,
      deciderAuthorized: false,
    });
    expect(level).toBeNull();
  });

  it('decider 授权只能给 plurality_decider，不能伪装成 supermajority', () => {
    const level = computeConsensusLevel({
      acceptWeight: 2,
      frozenWeight: 4,
      independentSupport: true,
      deciderAuthorized: true,
    });
    expect(level).toBe('plurality_decider');
  });

  it('A=0 时 decider 授权也不给共识', () => {
    expect(
      computeConsensusLevel({ acceptWeight: 0, frozenWeight: 3, independentSupport: true, deciderAuthorized: true })
    ).toBeNull();
    expect(
      computeConsensusLevel({ acceptWeight: 0, frozenWeight: 3, independentSupport: false, deciderAuthorized: true })
    ).toBeNull();
  });

  it('无独立支持不授予（仅原作者/decider accept）', () => {
    expect(
      computeConsensusLevel({ acceptWeight: 2, frozenWeight: 3, independentSupport: false, deciderAuthorized: true })
    ).toBeNull();
  });

  it('阈值边界：2/3 含等号（整数运算），全体 accept 为 unanimous', () => {
    expect(
      computeConsensusLevel({ acceptWeight: 2, frozenWeight: 3, independentSupport: true, deciderAuthorized: false })
    ).toBe('supermajority');
    expect(
      computeConsensusLevel({ acceptWeight: 3, frozenWeight: 3, independentSupport: true, deciderAuthorized: false })
    ).toBe('unanimous');
  });
});

describe('聚合：合并后一人两票只计一次', () => {
  it('同一人对合并方向的 top-1 只映射一次，次分取 max', () => {
    const ballots = [mkBallot('v1', ['p-1'], { 'p-1': 9, 'p-2': 8 })];
    const agg = aggregateBallots(ballots, (pid) => (pid === 'p-1' || pid === 'p-2' ? 'd-01' : pid));
    const d = agg.get('d-01')!;
    expect(d.top1).toBe(1); // 不是 2
    expect(d.score).toBe(9); // max(9,8)，不是 17
  });
});

describe('票面校验', () => {
  it('禁自投：排名/打分出现自己即整票作废', () => {
    const ctx = ballotCtx('alice', 'p-01', ['p-01', 'p-02', 'p-03']);
    const raw = {
      ranked: ['A', 'B'], // A 是自己
      scores: { A: 9, B: 7 },
      reasons: {},
      reason: 'self vote',
    };
    const check = validateBallot(raw, ctx);
    expect(check.ok).toBe(false);
    expect(check.ballot).toBeUndefined();
  });

  it('ranked 与 scores 覆盖集合不一致 → 作废', () => {
    const ctx = ballotCtx('alice', 'p-01', ['p-01', 'p-02', 'p-03']);
    const raw = {
      ranked: ['B', 'C'],
      scores: { B: 9 }, // 缺 C
      reasons: {},
      reason: 'mismatch',
    };
    expect(validateBallot(raw, ctx).ok).toBe(false);
  });

  it('排名顺序与分数顺序不一致 → 作废', () => {
    const ctx = ballotCtx('alice', 'p-01', ['p-01', 'p-02', 'p-03']);
    const raw = {
      ranked: ['B', 'C'],
      scores: { B: 7, C: 9 }, // C 分更高却排后面
      reasons: {},
      reason: 'order mismatch',
    };
    expect(validateBallot(raw, ctx).ok).toBe(false);
  });

  it('合法票通过', () => {
    const ctx = ballotCtx('alice', 'p-01', ['p-01', 'p-02', 'p-03']);
    const raw = {
      ranked: ['B', 'C'],
      scores: { B: 9, C: 7 },
      reasons: { B: '好', C: '可' },
      reason: 'ok',
    };
    const check = validateBallot(raw, ctx);
    expect(check.ok).toBe(true);
    expect(check.ballot?.rankedIds).toEqual(['p-02', 'p-03']);
  });

  it('accepts a bare label and the 方案 prefix models actually emit', () => {
    const ctx = ballotCtx('alice', 'p-01', ['p-01', 'p-02', 'p-03']);
    const check = validateBallot({
      ranked: ['方案 C'],
      scores: { '方案 C': 8 },
      reasons: { '方案 C': '更稳' },
      reason: '选 C',
    }, ctx);
    expect(check.ok).toBe(true);
    expect(check.ballot?.rankedIds).toEqual(['p-03']);
    expect(check.ballot?.reasonsById['p-03']).toBe('更稳');
    expect(validateBallot({
      ranked: ['候选 C'],
      scores: { '候选 C': 8 },
    }, ctx).ok).toBe(false);
  });
});

describe('quorum', () => {
  it('有效响应不足 → 不通过（blocked）', () => {
    expect(checkQuorum(3, 1, 2).ok).toBe(false);
  });
  it('|E| < 2 直接不通过', () => {
    expect(checkQuorum(1, 1, 2).ok).toBe(false);
  });
  it('满足 max(quorum_min, ceil(|E|/2)) → 通过', () => {
    expect(checkQuorum(3, 2, 2).ok).toBe(true);
    expect(checkQuorum(5, 3, 2).ok).toBe(true);
    expect(checkQuorum(5, 2, 2).ok).toBe(false);
  });
});

describe('required_dissent_ids', () => {
  it('被过滤方向 top1 ≥ 70% 获胜者 → 受保护异议', () => {
    const ids = requiredDissentIds({
      filteredTop1: new Map([['p-b', 7]]),
      winnerTop1: 10,
      finalRejected: [],
      mergedIds: new Set(),
    });
    expect(ids).toContain('p-b');
  });
  it('被合并的方向不计入', () => {
    const ids = requiredDissentIds({
      filteredTop1: new Map([['p-b', 9]]),
      winnerTop1: 10,
      finalRejected: [],
      mergedIds: new Set(['p-b']),
    });
    expect(ids).not.toContain('p-b');
  });
});

describe('material_hash', () => {
  it('确定性：相同输入相同哈希，版本/内容变化则变化', () => {
    const h1 = materialHash(1, { a: 1 });
    expect(materialHash(1, { a: 1 })).toBe(h1);
    expect(materialHash(2, { a: 1 })).not.toBe(h1);
    expect(materialHash(1, { a: 2 })).not.toBe(h1);
  });
});

// ---------------------------------------------------------------------------
// Mock provider 端到端：3 人（alice/bob/carol，decider=carol），K_select=1
// 投票：alice→[B,C]、bob→[A,C]、carol→[A,B]；top1: A=2,B=1 → M=1 → host 组装
// → Phase 6 全员 accept → unanimous
// ---------------------------------------------------------------------------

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

/** 按 [witan-v2:...] 标记分发脚本化回复。 */
function scripted(handlers: Record<string, (msgs: ChatMessage[]) => string>) {
  return (_callIndex: number, messages: ChatMessage[]) => {
    const text = messages.map((m) => m.content).join('\n');
    for (const [marker, fn] of Object.entries(handlers)) {
      if (text.includes(marker)) return fn(messages);
    }
    throw new Error(`no scripted reply for prompt: ${text.slice(0, 160)}`);
  };
}

/** Phase 2 投票回复：从 prompt 的 --- 方案 X --- 块按 summary 标记解析标签。 */
function ballotReply(ownTag: string, firstTag: string, secondTag: string) {
  return scripted({
    '[witan-v2:phase-2-ballot]': (messages) => {
      const text = messages.map((m) => m.content).join('\n');
      const labelOf = (tag: string): string => {
        // 按块切分：[pre, label1, body1, label2, body2, ...]，找 body 含 tag 的块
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

/** 合并多个 scripted handler（同一 participant 在多阶段被调用）。 */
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

describe('端到端（mock provider）：M=1 → host 组装 → 全员确认', () => {
  it('completed + unanimous + 2 个行动项', async () => {
    const phase1: Record<string, string> = {
      alice: proposalJson('SUMMARY-A', '缓存优先方案', '缓存穿透导致 DB 过载'),
      bob: proposalJson('SUMMARY-B', '队列削峰方案', '队列堆积延迟增高'),
      carol: proposalJson('SUMMARY-C', '限流降级方案', '限流阈值误伤正常流量'),
    };
    const mocks: Record<string, MockProvider> = {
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

    const result = await deliberateV2('如何降低系统 P99 延迟？', e2eConfig(), {
      createProvider: (id) => mocks[id],
    });

    expect(result.status).toBe('completed');
    expect(result.consensus_level).toBe('unanimous');
    expect(result.action_items).toHaveLength(2);
    expect(result.stop_reason).toBe('confirmed');
    if (result.status !== 'completed') throw new Error('Expected completed result');
    expect(result.material_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.confirmation?.A).toBe(3);
    expect(result.confirmation?.W_E).toBe(3);
  }, 60000);

  it('v2 返回原生共识结果', async () => {
    const mocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice', {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => proposalJson('SUMMARY-A', '缓存优先方案', '风险 A') }),
          ballotReply('SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C'),
          advocateReply('r-p-01-1'),
          criticPassReply(),
          confirmAcceptReply()
        ),
      }),
      bob: new MockProvider('bob', {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => proposalJson('SUMMARY-B', '队列削峰方案', '风险 B') }),
          ballotReply('SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C'),
          advocateReply('r-p-01-1'),
          criticPassReply(),
          confirmAcceptReply()
        ),
      }),
      carol: new MockProvider('carol', {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => proposalJson('SUMMARY-C', '限流降级方案', '风险 C') }),
          ballotReply('SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B'),
          advocateReply('r-p-01-1'),
          criticPassReply(),
          confirmAcceptReply()
        ),
      }),
    };
    const v2 = await deliberateV2('topic', e2eConfig(), { createProvider: (id) => mocks[id] });
    expect(v2.status).toBe('completed');
    if (v2.status !== 'completed') throw new Error('Expected completed result');
    expect(v2.conclusion).toBeTruthy();
    expect(v2.action_items).toHaveLength(2);
    expect(v2.protocol_version).toBe('witan-consensus/v2');
    expect(v2.audit.events.length).toBeGreaterThan(0);
  }, 60000);
});

describe('Phase 6 信息缺口（端到端）', () => {
  it('prints a gaps-block accept as an abstain with its reason', () => {
    expect(confirmationVoteLines([{
      voter: 'bob', vote: 'abstain', submitted_vote: 'accept', reason: '缺数据', gaps_block_conclusion: true,
    }])).toEqual(['- bob: abstain (submitted accept; gaps block the conclusion) — 缺数据']);
  });

  const confirmGapsReply = (gaps: unknown, flag: boolean) =>
    scripted({
      '[witan-v2:phase-6-confirm]': () => json({ vote: 'accept', risk_refs: [], new_risks: [], reason: '确认该行动包可执行', information_gaps: gaps, gaps_block_conclusion: flag }),
    });
  // 与上组 e2e 相同的 3 人剧本，只换 Phase 6 确认回复。
  const gapMocks = (confirmById: Record<string, ReturnType<typeof confirmAcceptReply>>) => ({
    alice: new MockProvider('alice', {
      replies: combine(
        scripted({ '[witan-v2:phase-1-proposal]': () => proposalJson('SUMMARY-A', '缓存优先方案', '风险 A') }),
        ballotReply('SUMMARY-A', 'SUMMARY-B', 'SUMMARY-C'),
        advocateReply('r-p-01-1'),
        criticPassReply(),
        confirmById.alice
      ),
    }),
    bob: new MockProvider('bob', {
      replies: combine(
        scripted({ '[witan-v2:phase-1-proposal]': () => proposalJson('SUMMARY-B', '队列削峰方案', '风险 B') }),
        ballotReply('SUMMARY-B', 'SUMMARY-A', 'SUMMARY-C'),
        advocateReply('r-p-01-1'),
        criticPassReply(),
        confirmById.bob
      ),
    }),
    carol: new MockProvider('carol', {
      replies: combine(
        scripted({ '[witan-v2:phase-1-proposal]': () => proposalJson('SUMMARY-C', '限流降级方案', '风险 C') }),
        ballotReply('SUMMARY-C', 'SUMMARY-A', 'SUMMARY-B'),
        advocateReply('r-p-01-1'),
        criticPassReply(),
        confirmById.carol
      ),
    }),
  });

  it('投票人缺口汇总：并集 + 去重 + flag 取或，v2 自身 status 与行动项不变', async () => {
    const mocks = gapMocks({
      alice: confirmGapsReply([
        { question: 'QPS 上限是多少？', why_needed: '容量方案无法取舍', suggested_source: 'docs/limits.md' },
        { question: '预算多少？', why_needed: '方案成本未知' },
      ], false),
      bob: confirmGapsReply([
        { question: 'QPS 上限是多少？', why_needed: '另一份理由（应被去重丢弃）' },
      ], true),
      carol: confirmAcceptReply(),
    });
    const result = await deliberateV2('如何降低系统 P99 延迟？', e2eConfig(), {
      createProvider: (id) => (mocks as Record<string, MockProvider>)[id],
    });
    expect(result.status).toBe('completed');
    // bob accepted and set gaps_block_conclusion, so that ballot is an abstain. A=2/3 is supermajority, not unanimous.
    expect(result.consensus_level).toBe('supermajority');
    if (result.status === 'completed') expect(result.confirmation.A).toBe(2);
    expect(result.confirmation_votes.find((v) => v.voter === 'bob')).toMatchObject({
      vote: 'abstain', submitted_vote: 'accept', gaps_block_conclusion: true, reason: '确认该行动包可执行',
    });
    expect(result.informationGaps).toHaveLength(2);
    expect(result.informationGaps.map((g) => g.id)).toEqual(['gap-1', 'gap-2']);
    expect(result.informationGaps[0]).toMatchObject({ question: 'QPS 上限是多少？', why_needed: '容量方案无法取舍', suggested_source: 'docs/limits.md' });
    expect(result.gapsBlockConclusion).toBe(true);
    // flag 不改 status 枚举，也不清空行动项。赞成票被改计为弃权后，等级可以下降。
    expect(result.action_items).toHaveLength(2);
  }, 60000);

  it('格式非法缺口：记入 parseErrors，投票照计', async () => {
    const mocks = gapMocks({
      alice: confirmGapsReply([{ question: '预算多少？' }], false),
      bob: confirmAcceptReply(),
      carol: confirmAcceptReply(),
    });
    const result = await deliberateV2('如何降低系统 P99 延迟？', e2eConfig(), {
      createProvider: (id) => (mocks as Record<string, MockProvider>)[id],
    });
    expect(result.status).toBe('completed');
    expect(result.consensus_level).toBe('unanimous');
    expect(result.informationGaps).toEqual([]);
    expect(result.parseErrors.join(' ')).toMatch(/phase6:alice: information_gaps\[0\]\.why_needed/);
  }, 60000);

  it('无缺口：字段恒存在且为空', async () => {
    const mocks = gapMocks({
      alice: confirmAcceptReply(),
      bob: confirmAcceptReply(),
      carol: confirmAcceptReply(),
    });
    const result = await deliberateV2('如何降低系统 P99 延迟？', e2eConfig(), {
      createProvider: (id) => (mocks as Record<string, MockProvider>)[id],
    });
    expect(result.status).toBe('completed');
    expect(result.informationGaps).toEqual([]);
    expect(result.gapsBlockConclusion).toBe(false);
  }, 60000);
});
