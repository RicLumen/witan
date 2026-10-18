/**
 * 共识协议 v2 编排器（docs/consensus-v2.md §5 六阶段）。
 *
 * - 逐字按设计文档实现；v1（src/deliberation/）不动，两者共存。
 * - 所有聚合/校验走 host.ts 纯函数；provider 只做"发 prompt 收 JSON"。
 * - 预算：§7.3 请求清单的调用计数硬上限，超限即停并 blocked(budget_exhausted)，不静默。
 * - 失败模型：每调用隔离；终态走 §3 completed/blocked/deadlock。
 */
import type { ParticipantConfig, WitanConfig } from '../config/types.js';
import type { AIProvider } from '../providers/types.js';
import { type DeliberationResult } from '../deliberation/output.js';
import { type ConsensusResultV2 } from './types.js';
import { EmbeddingProvider } from './embedding.js';
export interface ConsensusOptions {
    onEvent?: (event: string) => void;
    createProvider?: (id: string, cfg: ParticipantConfig) => AIProvider;
    embedding?: EmbeddingProvider;
    runId?: string;
}
export declare function deliberateV2(topic: string, config: WitanConfig, opts?: ConsensusOptions): Promise<ConsensusResultV2>;
/**
 * 把 v2 结果塞进 v1 DeliberationResult 形状，供 MCP `deliberation_status` 复用
 *（`jobToResult` 直接读取该形状的字段）。
 * - completed → completed；blocked → blocked；deadlock → partial
 * - stages：v2 phase 名经 detail 保留，stage 字段做类型适配
 * - v2 无 verifier → verification.status='skipped'（诚实标记，不伪造）
 */
export declare function consensusToDeliberationResult(r: ConsensusResultV2, topic: string, deciderId?: string): DeliberationResult;
