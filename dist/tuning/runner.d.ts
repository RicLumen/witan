import { QuotaLedger } from '../deliberation/scheduler.js';
import type { ParticipantConfig, WitanConfig } from '../config/types.js';
import type { AIProvider } from '../providers/types.js';
import type { TuningGrid, TuningReport, TuningTask } from './types.js';
export interface TuningRunnerOptions {
    tasks: TuningTask[];
    grid: TuningGrid;
    baseConfig: WitanConfig;
    createProvider: (id: string, cfg: ParticipantConfig) => AIProvider;
    corpusVersion: string;
    witanVersion?: string;
    /**
     * 共享账户账本。每格仍用自己的调用预算调度器（200 是单次审议
     * 上限），记账打到同一账本。缺省时每格自建内存账本，与直接
     * 调用 deliberate() 相同。
     */
    ledger?: QuotaLedger;
    /** 中断信号：中止整网，不把中断记成 error 行。 */
    signal?: AbortSignal;
}
/** 校验任务集：id 唯一、mustContain 非空且归一化后非空；否则 fail-fast。 */
export declare function validateTasks(tasks: TuningTask[]): void;
export declare function runTuningGrid(options: TuningRunnerOptions): Promise<TuningReport>;
