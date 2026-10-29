import type { WitanConfig } from '../config/types.js';
import type { TuningGrid, TuningTask } from './types.js';
export declare const DEFAULT_GRID: TuningGrid;
/** 网格文件格式：efforts 用 null 表示“不填档位”（JSON 无 undefined）。 */
export declare function parseGridFile(raw: unknown): TuningGrid;
export declare function loadTasksFile(path: string): TuningTask[];
/**
 * 分发次数上界：格点数 × 任务数 × 单运行上界（ deliberators × 最大轮数
 * + summarize/verify/decide 各 1）。是上界而非预测（失败、提前终止
 * 只会更少），仅用于确认提示。
 */
export declare function estimateCallUpperBound(grid: TuningGrid, taskCount: number, deliberatorCount: number): number;
export interface TuneCliOptions {
    tasksPath?: string;
    gridPath?: string;
    outDir: string;
    baseConfig: WitanConfig;
    mock?: boolean;
    yes?: boolean;
    /** 测试注入；默认走交互确认。 */
    confirm?: () => Promise<boolean>;
    /** 中断整网（CLI 的 SIGINT/SIGTERM）。确认提示也会因此停下。 */
    signal?: AbortSignal;
    /**
     * 调用方接管状态锁，在本函数返回之后再释放（CLI 要先收割
     * 子进程）。未提供时，本函数在完成、失败和中断路径自己释放。
     */
    onLock?: (lock: {
        release(): void;
    }) => void;
}
export declare function runTuneCommand(opts: TuneCliOptions): Promise<{
    reportPath: string;
    jsonPath: string;
}>;
