export function normalizeText(s) {
    return s.toLowerCase().replace(/\s+/g, '');
}
/**
 * 判定 decider 交付文本是否答对：mustContain 全命中且 mustNotContain
 * 全未命中。mustContain 为空的任务视为 malformed，判错（fail-closed；
 * 运行器在网格开始前也会整体校验并抛错）。
 */
export function checkTask(decisionText, task) {
    const hay = normalizeText(decisionText);
    const matched = [];
    const missed = [];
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
