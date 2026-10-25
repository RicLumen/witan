/**
 * 确定性 checker：归一化子串匹配，不依赖模型裁判。
 * 归一化 = 小写折叠 + 删除全部空白（中文“鸡 6 只”与“鸡6只”同义）。
 */
import type { TuningTask } from './types.js';
export declare function normalizeText(s: string): string;
export interface CheckOutcome {
    correct: boolean;
    matched: string[];
    missed: string[];
    forbiddenHit: string[];
}
/**
 * 判定 decider 交付文本是否答对：mustContain 全命中且 mustNotContain
 * 全未命中。mustContain 为空的任务视为 malformed，判错（fail-closed；
 * 运行器在网格开始前也会整体校验并抛错）。
 *
 * 纵深防御：归一化后为空的关键字（如纯空白）会匹配任何文本，因此
 * checker 层同样 fail-closed——任一字段含空白关键字即整题判错，
 * 不依赖调用方是否先跑过 validateTasks()。
 */
export declare function checkTask(decisionText: string, task: TuningTask): CheckOutcome;
