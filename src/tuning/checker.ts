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
 */
export function checkTask(decisionText: string, task: TuningTask): CheckOutcome {
  const hay = normalizeText(decisionText);
  const matched: string[] = [];
  const missed: string[] = [];
  for (const key of task.mustContain) {
    (hay.includes(normalizeText(key)) ? matched : missed).push(key);
  }
  const forbiddenHit = (task.mustNotContain ?? []).filter((key) => hay.includes(normalizeText(key)));
  return {
    correct: task.mustContain.length > 0 && missed.length === 0 && forbiddenHit.length === 0,
    matched,
    missed,
    forbiddenHit,
  };
}
