/**
 * 调优运行器：对同一任务集跑“轮数 × 思考强度”网格。
 * 每次运行 = 一次 deliberate()（v1），其余配置固定；运行间隔离
 * （独立调度器与 provider 实例）。单任务失败记为该格点的一次失败，
 * 不中断整网。
 */
import { deliberate } from '../deliberation/protocol.js';
import { checkTask, normalizeText } from './checker.js';
import { meteredProvider, meteredTokens } from './metering.js';
import { buildObservations } from './report.js';
/** 校验任务集：id 唯一、mustContain 非空且归一化后非空；否则 fail-fast。 */
export function validateTasks(tasks) {
    const seen = new Set();
    const bad = [];
    for (const task of tasks) {
        if (seen.has(task.id))
            bad.push(`${task.id} (duplicate id)`);
        seen.add(task.id);
        if (task.mustContain.length === 0)
            bad.push(`${task.id} (empty mustContain)`);
        for (const key of [...task.mustContain, ...(task.mustNotContain ?? [])]) {
            // 归一化后为空的关键字（如纯空白）会匹配任何文本，必须拦截。
            if (normalizeText(key) === '')
                bad.push(`${task.id} (blank keyword)`);
        }
    }
    if (bad.length)
        throw new Error(`invalid tuning tasks: ${bad.join(', ')}`);
}
function cellConfig(base, maxRounds, effort) {
    const config = JSON.parse(JSON.stringify(base));
    config.deliberation = { ...(config.deliberation ?? {}), max_rounds: maxRounds };
    for (const participant of Object.values(config.participants)) {
        if (effort === undefined)
            delete participant.reasoning_effort;
        else
            participant.reasoning_effort = effort;
    }
    return config;
}
function decisionTextOf(result) {
    const actions = result.actionItems.map((a) => `${a.title}\n${a.detail}`).join('\n');
    return `${result.decision.conclusion}\n${actions}`;
}
export async function runTuningGrid(options) {
    const { tasks, grid, baseConfig, createProvider, corpusVersion } = options;
    validateTasks(tasks);
    const roster = [...baseConfig.roles.deliberators];
    const models = {};
    for (const [id, cfg] of Object.entries(baseConfig.participants)) {
        models[id] = cfg.model ?? '(default)';
    }
    const cells = [];
    for (const maxRounds of grid.maxRounds) {
        for (const effort of grid.efforts) {
            const rows = [];
            for (const task of tasks) {
                const calls = [];
                const config = cellConfig(baseConfig, maxRounds, effort);
                const started = Date.now();
                let row;
                try {
                    const result = await deliberate(task.topic, config, {
                        createProvider: (id, cfg) => meteredProvider(createProvider(id, cfg), calls),
                    });
                    const outcome = checkTask(decisionTextOf(result), task);
                    row = {
                        taskId: task.id,
                        correct: outcome.correct,
                        matched: outcome.matched,
                        missed: outcome.missed,
                        forbiddenHit: outcome.forbiddenHit,
                        status: result.status,
                        callsMade: result.callsMade,
                        estimatedTokens: meteredTokens(calls),
                        wallMs: Date.now() - started,
                        verificationPassed: result.verification.status === 'passed',
                        parseErrorCount: result.parseErrors.length,
                        actionItemsEmpty: result.actionItems.length === 0,
                    };
                }
                catch (err) {
                    // 单任务失败不中断整网：记为失败行（accuracy 计 0）。
                    // callsMade 取 wrapper 观测到的实际 chat 调用数（无结果可取）；
                    // parseErrorCount 无解析观测，恒为 0 且不计入解析错误率分母；
                    // 异常本身记在 error 字段，不伪装成观测值。
                    row = {
                        taskId: task.id,
                        correct: false,
                        matched: [],
                        missed: [...task.mustContain],
                        forbiddenHit: [],
                        status: 'error',
                        callsMade: calls.length,
                        estimatedTokens: meteredTokens(calls),
                        wallMs: Date.now() - started,
                        verificationPassed: false,
                        parseErrorCount: 0,
                        actionItemsEmpty: true,
                        error: err instanceof Error ? err.message : String(err),
                    };
                }
                rows.push(row);
            }
            const n = rows.length;
            const mean = (xs) => (n === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / n);
            // 解析错误率只按完成运行计：error 行无解析观测，不进分母。
            const completed = rows.filter((r) => r.status !== 'error');
            const parseMean = (xs) => (completed.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / completed.length);
            cells.push({
                maxRounds,
                effort,
                taskCount: n,
                accuracy: n === 0 ? 0 : rows.filter((r) => r.correct).length / n,
                verificationPassedRate: mean(rows.map((r) => (r.verificationPassed ? 1 : 0))),
                parseErrorRate: parseMean(completed.map((r) => (r.parseErrorCount > 0 ? 1 : 0))),
                blockedRate: mean(rows.map((r) => (r.status === 'blocked' || r.status === 'error' ? 1 : 0))),
                actionItemsEmptyRate: mean(rows.map((r) => (r.actionItemsEmpty ? 1 : 0))),
                meanCallsMade: mean(rows.map((r) => r.callsMade)),
                totalCallsMade: rows.reduce((a, r) => a + r.callsMade, 0),
                meanEstimatedTokens: mean(rows.map((r) => r.estimatedTokens)),
                totalEstimatedTokens: rows.reduce((a, r) => a + r.estimatedTokens, 0),
                meanWallMs: mean(rows.map((r) => r.wallMs)),
                rows,
            });
        }
    }
    return {
        generatedAt: new Date().toISOString(),
        corpusVersion,
        witanVersion: options.witanVersion ?? 'dev',
        grid,
        roster,
        models,
        cells,
        observations: buildObservations(cells),
    };
}
