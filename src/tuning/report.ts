/**
 * 调优报告：聚合 + Markdown 渲染 + 机械观测段落。
 * 观测只陈述数据关系；任何默认值变更都必须另行走兼容性决策，
 * 本模块永不输出“应改为默认值”的结论。
 */
import type { TuningCell, TuningReport } from './types.js';

function fmt(n: number, digits = 2): string {
  return n.toFixed(digits);
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

/**
 * 机械观测（不含价值判断）：
 * - 最佳 accuracy 格点；
 * - 达到最佳 accuracy 95% 的最便宜格点（按 meanEstimatedTokens）；
 * - 全网最便宜格点。
 * 措辞一律为观测陈述，末尾附红线声明。
 */
export function buildObservations(cells: TuningCell[]): string[] {
  if (cells.length === 0) return ['暂无格点数据。'];
  const obs: string[] = [];
  const best = cells.reduce((a, b) => (b.accuracy > a.accuracy ? b : a));
  obs.push(
    `最佳 accuracy：轮数 ${best.maxRounds} / 档位 ${best.effort ?? '(默认)'}，accuracy ${pct(best.accuracy)}，平均估算 token ${Math.round(best.meanEstimatedTokens)}。`,
  );
  const threshold = best.accuracy * 0.95;
  const nearBest = cells.filter((c) => c.accuracy >= threshold);
  if (nearBest.length > 0) {
    const cheapest = nearBest.reduce((a, b) => (b.meanEstimatedTokens < a.meanEstimatedTokens ? b : a));
    obs.push(
      `达到最佳 accuracy 95%（≥${pct(threshold)}）的最便宜格点：轮数 ${cheapest.maxRounds} / 档位 ${cheapest.effort ?? '(默认)'}，accuracy ${pct(cheapest.accuracy)}，平均估算 token ${Math.round(cheapest.meanEstimatedTokens)}（为最佳格点的 ${best.meanEstimatedTokens > 0 ? pct(cheapest.meanEstimatedTokens / best.meanEstimatedTokens) : '—'}）。`,
    );
  }
  const cheapestOverall = cells.reduce((a, b) => (b.meanEstimatedTokens < a.meanEstimatedTokens ? b : a));
  obs.push(
    `全网最便宜格点：轮数 ${cheapestOverall.maxRounds} / 档位 ${cheapestOverall.effort ?? '(默认)'}，accuracy ${pct(cheapestOverall.accuracy)}，平均估算 token ${Math.round(cheapestOverall.meanEstimatedTokens)}。`,
  );
  obs.push('以上仅为观测与建议；任何默认值变更需另行走兼容性决策，本报告不决定默认值。');
  return obs;
}

export function renderReportMarkdown(report: TuningReport): string {
  const lines: string[] = [];
  lines.push('# 实测调优报告');
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 任务集版本：${report.corpusVersion}`);
  lines.push(`- witan 版本：${report.witanVersion}`);
  lines.push(`- roster：${report.roster.join(', ')}`);
  lines.push(`- 模型：${Object.entries(report.models).map(([id, model]) => `${id}=${model}`).join(', ')}`);
  lines.push('- token 口径：字符估算（chars/4），不是账单口径；跨 provider/模型比较时只看相对关系。');
  lines.push('');
  lines.push('| 轮数 | 档位 | accuracy | 核验通过率 | 解析错误率 | blocked 率 | 空行动项率 | 平均分发 | 平均估算 token | 平均墙钟 ms |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const cell of report.cells) {
    lines.push(
      `| ${cell.maxRounds} | ${cell.effort ?? '(默认)'} | ${pct(cell.accuracy)} | ${pct(cell.verificationPassedRate)} | ${pct(cell.parseErrorRate)} | ${pct(cell.blockedRate)} | ${pct(cell.actionItemsEmptyRate)} | ${fmt(cell.meanCallsMade, 1)} | ${Math.round(cell.meanEstimatedTokens)} | ${Math.round(cell.meanWallMs)} |`,
    );
  }
  lines.push('');
  lines.push('## 观测与建议');
  lines.push('');
  for (const obs of report.observations) lines.push(`- ${obs}`);
  lines.push('');
  return lines.join('\n');
}
