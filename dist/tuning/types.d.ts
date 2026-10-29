/**
 * 实测调优（ROADMAP 第 8 项）类型：任务集、网格、指标、报告。
 * 只产出建议，不改任何默认值。
 */
/** 一道带标准答案的评测任务。 */
export interface TuningTask {
    id: string;
    /** 发给 v1 的研讨话题。 */
    topic: string;
    /** 判定为对必须全部命中的关键事实（归一化子串匹配）。 */
    mustContain: string[];
    /** 任一命中即判错的已知错误答案。 */
    mustNotContain?: string[];
    /** 出题意图（人工可读，不进入 checker）。 */
    notes?: string;
}
/** 网格维度：轮数 × 思考强度。undefined 表示不填档位（provider 默认）。 */
export interface TuningGrid {
    maxRounds: number[];
    efforts: (string | undefined)[];
}
/** 单任务在单个格点上的原始行。 */
export interface TuningTaskRow {
    taskId: string;
    correct: boolean;
    /** 命中的关键事实。 */
    matched: string[];
    /** 未命中的关键事实。 */
    missed: string[];
    /** 命中的禁用事实。 */
    forbiddenHit: string[];
    status: string;
    /**
     * 调用数：完成行取结果调度器计数；error 行无结果，取 metering
     * wrapper 观测到的实际 chat 调用数（两者在无重试时一致）。
     */
    callsMade: number;
    estimatedTokens: number;
    wallMs: number;
    verificationPassed: boolean;
    /**
     * 完成运行的解析错误数；error 行无解析观测，恒为 0 且不计入
     * parseErrorRate 的分母（见 runner 聚合），不伪装成观测值。
     */
    parseErrorCount: number;
    actionItemsEmpty: boolean;
    /**
     * error 行：运行异常。blocked 行：仅当日配额耗尽后未再调用模型
     * 时带上配额原因。完成行与审议自身返回的 blocked 不填。
     */
    error?: string;
}
/** 单个格点的汇总。 */
export interface TuningCell {
    maxRounds: number;
    effort: string | undefined;
    taskCount: number;
    accuracy: number;
    verificationPassedRate: number;
    parseErrorRate: number;
    blockedRate: number;
    actionItemsEmptyRate: number;
    meanCallsMade: number;
    totalCallsMade: number;
    meanEstimatedTokens: number;
    totalEstimatedTokens: number;
    meanWallMs: number;
    rows: TuningTaskRow[];
}
/** 报告：配置快照 + 格点汇总 + 观测段落（只建议，不改默认值）。 */
export interface TuningReport {
    generatedAt: string;
    corpusVersion: string;
    witanVersion: string;
    grid: TuningGrid;
    roster: string[];
    models: Record<string, string>;
    cells: TuningCell[];
    observations: string[];
}
