/**
 * 调优运行器：对同一任务集跑“轮数 × 思考强度”网格。
 * 每次运行 = 一次 deliberate()（v1），其余配置固定；运行间隔离
 * （独立调度器与 provider 实例）。单任务失败记为该格点的一次失败，
 * 不中断整网。
 *
 * 账户配额与单次审议预算分开：注入的 ledger 跨格共享（与
 * deliberate / MCP 同一本账），每格仍自建 QuotaScheduler，200
 * 的调用预算不跨格累计。日配额把某一格整轮挡死之后，尚未开始的
 * 任务记为 blocked，不再调用模型。
 */
import { deliberate } from '../deliberation/protocol.js';
import { QuotaExceededError, QuotaScheduler } from '../deliberation/scheduler.js';
import { throwIfAborted } from '../utils/cancellation.js';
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
function quotaGroupsOf(config) {
    const groups = {};
    for (const [id, participant] of Object.entries(config.participants)) {
        if (participant.quota_group !== undefined)
            groups[id] = participant.quota_group;
    }
    return groups;
}
/** 整轮被日配额挡死（不是单次审议的 200 调用预算，也不是部分阶段失败）。 */
function dailyQuotaStop(result) {
    if (result.status !== 'blocked')
        return undefined;
    const errors = result.rounds.flatMap((round) => round.responses.flatMap((response) => (response.error ? [response.error] : [])));
    if (errors.length === 0 || !errors.every((error) => error.includes('Daily quota exhausted')))
        return undefined;
    return errors[0];
}
function blockedQuotaRow(task, message, started) {
    return {
        taskId: task.id,
        correct: false,
        matched: [],
        missed: [...task.mustContain],
        forbiddenHit: [],
        status: 'blocked',
        callsMade: 0,
        estimatedTokens: 0,
        wallMs: Date.now() - started,
        verificationPassed: false,
        parseErrorCount: 0,
        actionItemsEmpty: true,
        error: message,
    };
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
    const quotaGroups = options.ledger ? quotaGroupsOf(baseConfig) : undefined;
    // 日配额一旦把整轮挡死，后面的任务不再启动：继续跑也只会在
    // acquire 处被同一本账拒绝，行状态是 blocked 而不是 error。
    let quotaStop;
    for (const maxRounds of grid.maxRounds) {
        for (const effort of grid.efforts) {
            const rows = [];
            for (const task of tasks) {
                throwIfAborted(options.signal);
                const started = Date.now();
                if (quotaStop) {
                    rows.push(blockedQuotaRow(task, quotaStop, started));
                    continue;
                }
                const calls = [];
                const config = cellConfig(baseConfig, maxRounds, effort);
                let row;
                try {
                    // 200 是单次审议预算，按格重置；账户日配额在 ledger 上连续累计。
                    const scheduler = options.ledger
                        ? new QuotaScheduler(200, options.ledger, { quotaGroups, signal: options.signal })
                        : undefined;
                    const result = await deliberate(task.topic, config, {
                        createProvider: (id, cfg) => meteredProvider(createProvider(id, cfg), calls),
                        ...(scheduler ? { scheduler } : {}),
                        signal: options.signal,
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
                    const stop = dailyQuotaStop(result);
                    if (stop)
                        quotaStop = stop;
                }
                catch (err) {
                    // 中断不是这一格的失败：整网停，不写 error 行，也不继续后面的格。
                    if (options.signal?.aborted)
                        throw err;
                    // 日配额（以及逃出 deliberate 的 QuotaExceededError）与审议
                    // 内部处理一致：这一格 blocked，日配额耗尽则剩下的格也不再调用。
                    // 单次 200 调用预算只挡住这一格，下一格有自己的预算。
                    if (err instanceof QuotaExceededError) {
                        const message = `quota: ${err.message}`;
                        row = blockedQuotaRow(task, message, started);
                        if (err.message.includes('Daily quota exhausted'))
                            quotaStop = message;
                    }
                    else {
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
