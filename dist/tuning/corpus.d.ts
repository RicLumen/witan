/**
 * 初始任务集 v1：12 题，事实 / 算术 / 逻辑 / 代码走查四类。
 * 每题答案须有区分度（轮数/档位变化能改变结果），避免全对或全错
 * 的无效题。checker 为归一化子串匹配（见 checker.ts）。
 *
 * anti-fact 准则（astra round 1 P1 教训）：裸 token anti-fact
 * （如邻数、错误首都）会否决正确的论证过程——正确结论常在推导中
 * 提及邻数或排除错误选项，而子串否决无法区分“错误结论”与“正确
 * 论证”。因此本集不用裸 token anti-fact：mustContain 本身已能
 * 区分对错（答错即 miss）。mustNotContain 只留给未来“正确结论
 * 绝不会陈述的短语”型用例，本集暂不使用。
 */
import type { TuningTask } from './types.js';
export declare const CORPUS_VERSION = "tuning-corpus-v1";
export declare const TUNING_CORPUS_V1: TuningTask[];
