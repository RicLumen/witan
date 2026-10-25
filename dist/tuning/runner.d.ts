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
}
/** 校验任务集：id 唯一、mustContain 非空且归一化后非空；否则 fail-fast。 */
export declare function validateTasks(tasks: TuningTask[]): void;
export declare function runTuningGrid(options: TuningRunnerOptions): Promise<TuningReport>;
