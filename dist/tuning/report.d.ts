/**
 * 调优报告：聚合 + Markdown 渲染 + 机械观测段落。
 * 观测只陈述数据关系；任何默认值变更都必须另行走兼容性决策，
 * 本模块永不输出“应改为默认值”的结论。
 */
import type { TuningCell, TuningReport } from './types.js';
/**
 * 机械观测（不含价值判断）：
 * - 最佳 accuracy 格点；
 * - 达到最佳 accuracy 95% 的最便宜格点（按 meanEstimatedTokens）；
 * - 全网最便宜格点。
 * 措辞一律为观测陈述，末尾附红线声明。
 */
export declare function buildObservations(cells: TuningCell[]): string[];
export declare function renderReportMarkdown(report: TuningReport): string;
