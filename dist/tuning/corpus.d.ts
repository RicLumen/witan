/**
 * 初始任务集 v1：12 题，事实 / 算术 / 逻辑 / 代码走查四类。
 * 每题答案须有区分度（轮数/档位变化能改变结果），避免全对或全错
 * 的无效题。checker 为归一化子串匹配（见 checker.ts），答案设计
 * 以多关键字 AND + 最近错误答案作 anti-fact 降低误判。
 */
import type { TuningTask } from './types.js';
export declare const CORPUS_VERSION = "tuning-corpus-v1";
export declare const TUNING_CORPUS_V1: TuningTask[];
