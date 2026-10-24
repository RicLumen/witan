/**
 * 确定性 checker：归一化子串匹配，不依赖模型裁判。
 * 归一化 = 小写折叠 + 删除全部空白（中文“鸡 6 只”与“鸡6只”同义）。
 */
import type { TuningTask } from './types.js';

export function normalizeText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '');
}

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
export function checkTask(decisionText: string, task: TuningTask): CheckOutcome {
  const hay = normalizeText(decisionText);
  const blankMust = task.mustContain.filter((key) => normalizeText(key) === '');
  const blankForbidden = (task.mustNotContain ?? []).filter((key) => normalizeText(key) === '');
  const mustKeys = task.mustContain.filter((key) => normalizeText(key) !== '');
  const forbiddenKeys = (task.mustNotContain ?? []).filter((key) => normalizeText(key) !== '');
  const matched = mustKeys.filter((key) => hay.includes(normalizeText(key)));
  const missed = [...mustKeys.filter((key) => !hay.includes(normalizeText(key))), ...blankMust];
  const forbiddenHit = forbiddenKeys.filter((key) => hay.includes(normalizeText(key)));
  const malformed = blankMust.length > 0 || blankForbidden.length > 0 || mustKeys.length === 0;
  return {
    correct: !malformed && matched.length === mustKeys.length && forbiddenHit.length === 0,
    matched,
    missed,
    forbiddenHit,
  };
}
