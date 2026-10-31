/**
 * UAA-L15: the v2 MCP receipt projection is the attempt ledger, and the
 * human line uses the same row. Estimates stored only as budget tokens
 * are not rendered as receipt usage.
 */
import { describe, expect, it } from 'vitest';
import { collectV2Receipts, formatLedgerReceipt } from '../deliberation/output.js';
import { jobToResult } from '../mcp/jobs.js';
import type { AttemptUsage } from './metering.js';
import type { ConsensusResultV2 } from './types.js';

const reported: AttemptUsage = {
  attemptId: 'phase1:alice:phase1:alice#1',
  cls: 'phase1',
  provider: 'alice',
  inputTokens: 10,
  outputTokens: 4,
  reserved: 100,
  settled: 15,
  ok: true,
  requestedModel: 'gpt',
  reportedModel: 'gpt',
  reportedInputTokens: 11,
  reportedOutputTokens: 4,
  usageSource: 'reported',
  gatewayVisibility: 'gateway',
  upstreamAttempts: 2,
  connectionRef: 'gw',
};

const failed: AttemptUsage = {
  attemptId: 'phase1:bob:phase1:bob#1',
  cls: 'phase1',
  provider: 'bob',
  inputTokens: 3,
  outputTokens: 0,
  reserved: 10,
  settled: 10,
  ok: false,
  usageSource: 'unknown',
  gatewayVisibility: 'unknown',
};

describe('v2 receipt projection', () => {
  it('copies ledger fields and keeps the three source labels independent', () => {
    const omitted: AttemptUsage = {
      ...reported,
      attemptId: 'phase1:carol:phase1:carol#1',
      provider: 'carol',
      requestedModel: 'm',
      reportedModel: null,
      upstreamReported: false,
      reportedInputTokens: undefined,
      reportedOutputTokens: undefined,
      usageSource: 'unknown',
    };
    const rows = [reported, omitted, failed];
    const projected = collectV2Receipts(rows);
    expect(projected).toHaveLength(rows.length);
    expect(projected[0]).toMatchObject({
      attemptId: reported.attemptId,
      participant: 'alice',
      cls: 'phase1',
      requestedModel: 'gpt',
      reportedModel: 'gpt',
      source: 'gateway',
      usageSource: 'reported',
      reportedInputTokens: 11,
      reportedOutputTokens: 4,
      upstreamAttempts: 2,
      mismatch: false,
      receiptUnreported: false,
      upstreamUnreported: false,
      upstreamReportUnknown: true,
      ok: true,
    });
    expect(projected[1]).toMatchObject({
      reportedModel: null,
      receiptUnreported: true,
      upstreamUnreported: true,
      upstreamReportUnknown: false,
      upstreamReported: false,
    });
    expect(projected[1].reportedInputTokens).toBeUndefined();
    expect(projected[2]).toMatchObject({
      participant: 'bob',
      ok: false,
      receiptUnreported: false,
      upstreamReportUnknown: false,
    });
    expect(projected[2].requestedModel).toBeUndefined();

    const line = formatLedgerReceipt(reported)!;
    expect(line).toContain('phase1 alice');
    expect(line).toContain('请求 gpt / 回执 gpt');
    expect(line).toContain('输入 11 / 输出 4');
    expect(line).toContain('上游是否报告未知');
    expect(line).not.toContain('上游未报');
    const both = formatLedgerReceipt(omitted)!;
    expect(both).toContain('回执未报');
    expect(both).toContain('上游未报');
    expect(both).not.toContain('上游是否报告未知');
    expect(formatLedgerReceipt(failed)).toBeNull();
  });

  it('projects the same ledger through jobToResult, and an old result has an empty list', () => {
    const usage = [reported, failed];
    const v2 = {
      protocol_version: 'witan-consensus/v2',
      status: 'blocked',
      consensus_level: null,
      usage,
    } as unknown as ConsensusResultV2;
    const out = jobToResult({
      id: 'witan-1', status: 'blocked', startedAt: 't', progress: [], resultV2: v2, protocol: 'v2',
    });
    expect(out.receipts).toEqual(collectV2Receipts(usage));
    expect(out.v2_result).toBe(v2);
    const legacy = jobToResult({
      id: 'witan-old', status: 'blocked', startedAt: 't', progress: [],
      resultV2: { protocol_version: 'witan-consensus/v2', status: 'blocked' } as unknown as ConsensusResultV2,
      protocol: 'v2',
    });
    expect(legacy.receipts).toEqual([]);
  });
});
