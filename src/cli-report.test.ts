import { describe, expect, it } from 'vitest';
import { confirmationTallyLine, openMajorRiskLines, renderV1Report, renderV2Report } from './cli-report.js';
import type { DeliberationResult } from './deliberation/output.js';
import type { ConsensusResultV2 } from './consensus/types.js';

const v1 = (): DeliberationResult => ({
  topic: '是否上线',
  status: 'partial',
  stages: [{ stage: 'verify', status: 'partial' }],
  participants: ['alice'],
  participantLabels: { alice: '观点A' },
  degraded: [],
  rounds: [],
  summaryMarkdown: '总结',
  summaryStatus: 'ok',
  verification: {
    status: 'failed',
    verifier: 'bob',
    issues: ['把单方意见写成了共识'],
    verifiedConclusion: '修正后的总结',
    rawText: '',
  },
  decision: { decider: 'carol', decidedBy: 'carol', conclusion: '先补数据', confidence: 'low', dissent: [], rawText: '', approvedActions: [] },
  actionItems: [],
  informationGaps: [{ id: 'gap-1', question: 'QPS 上限是多少？', why_needed: '容量方案无法取舍', suggested_source: 'docs/limits.md' }],
  gapsBlockConclusion: true,
  parseErrors: [],
  callsMade: 1,
  startedAt: 't0',
  finishedAt: 't1',
});

describe('CLI markdown reports', () => {
  it('prints v1 gaps, the block flag, and verifier issues', () => {
    const md = renderV1Report(v1());
    expect(md).toContain('Issues found:');
    expect(md).toContain('- 把单方意见写成了共识');
    expect(md).toContain('gapsBlockConclusion: true');
    expect(md).toContain('[gap-1] QPS 上限是多少？');
    expect(md).toContain('容量方案无法取舍');
    expect(md).toContain('docs/limits.md');
  });

  it('prints v2 open major risks, dissent, confirmation counts, and gaps', () => {
    const result = {
      protocol_version: 'witan-consensus/v2',
      topic: '缓存还是队列',
      status: 'completed',
      stop_reason: 'confirmed',
      conclusion: '先上缓存',
      confidence: 'medium',
      dissent: [{ direction_id: 'd-02', strongest_argument_ref: 'ev:d-02:field:goal', rejected_because: '队列延迟更高' }],
      participants: ['alice', 'bob', 'carol'],
      degraded: [],
      phases: [{ phase: 'phase6', status: 'ok' }],
      risks: [
        { source_risk_id: 'r-1', risk_key: 'k', text: '缓存击穿仍开放', severity: 'major', status: 'open', origin: 'p-01' },
        { source_risk_id: 'r-2', risk_key: 'k2', text: '已缓解', severity: 'major', status: 'mitigated', origin: 'p-01' },
        { source_risk_id: 'r-3', risk_key: 'k3', text: '措辞小事', severity: 'minor', status: 'open', origin: 'p-01' },
      ],
      parseErrors: [],
      callsMade: 4,
      tokenUsage: { estimated: 1, upperBound: 2, cap: 3 },
      informationGaps: [{ id: 'gap-1', question: '预算上限？', why_needed: '否则无法判断是否可做' }],
      gapsBlockConclusion: true,
      confirmation_votes: [
        { voter: 'alice', vote: 'accept', submitted_vote: 'accept', reason: '行动可执行', gaps_block_conclusion: false },
        { voter: 'bob', vote: 'abstain', submitted_vote: 'accept', reason: '缺预算', gaps_block_conclusion: true },
        { voter: 'carol', vote: 'reject', submitted_vote: 'reject', reason: '风险还开着', gaps_block_conclusion: false },
      ],
      audit: { events: [], chain_head: 'genesis' },
      startedAt: 't0',
      finishedAt: 't1',
      consensus_level: 'plurality_decider',
      selected_direction_id: 'd-01',
      decision_rationale: '缓存方向票数更高。',
      material_hash: 'sha256:abc',
      material_version: 2,
      confirmation: { round: 1, A: 1, W_E: 3, window_ms: 5000, late_votes: 0, respondents: 3 },
      quorum: { phase: 'phase6', respondents: 3, required: 2 },
      action_items: [{ id: 'a-01', text: '部署缓存', owner: 'executor', risk_refs: [], verification: '看命中率' }],
      authorized: null,
    } as ConsensusResultV2;
    const md = renderV2Report(result);
    expect(md).toContain('[r-1] major: 缓存击穿仍开放');
    expect(md).not.toContain('措辞小事');
    expect(md).not.toContain('已缓解');
    expect(md).toContain('d-02: 队列延迟更高');
    expect(md).toContain('tallied A=1/3');
    expect(md).toContain('accept 1, reject 1, abstain 1');
    expect(md).toContain('bob: abstain (submitted accept; gaps block the conclusion) — 缺预算');
    expect(md).toContain('gapsBlockConclusion: true');
    expect(md).toContain('[gap-1] 预算上限？');
    expect(md).toContain('verify: 看命中率');
    expect(openMajorRiskLines(result.risks)).toEqual(['- [r-1] major: 缓存击穿仍开放']);
    expect(confirmationTallyLine(result.confirmation_votes)).toContain('of 3');
  });
});
