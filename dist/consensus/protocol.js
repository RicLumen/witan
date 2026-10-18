import { resolveParticipants } from '../providers/factory.js';
import { extractJsonBlock } from '../deliberation/output.js';
import { resolveConsensusV2Config, validateConsensusV2Config, } from './types.js';
import { aggregateBallots, canonicalize, checkQuorum, computeConsensusLevel, cosineSim, majorityProtected, materialHash, rankCandidates, requiredDissentIds, riskKey, selectRepresentative, sha256Hex, structuralEquivalent, validateBallot, } from './host.js';
import { ADVOCATE_PROMPT, AUTHORIZE_PROMPT, CONFIRM_PROMPT, CRITIC_PROMPT, DECIDER_SELECT_PROMPT, FIX_PROMPT, GRAY_ZONE_PROMPT, PHASE1_PROMPT, PHASE2_PROMPT, TIEBREAK_PROMPT, } from './prompts.js';
import { NullEmbeddingProvider } from './embedding.js';
/** 预算耗尽：内部信号，转为 blocked(budget_exhausted)。 */
class BudgetExceeded extends Error {
    constructor(cls) {
        super(`budget exhausted: call class "${cls}" over cap`);
        this.name = 'BudgetExceeded';
    }
}
/** §7.3 调用计数硬上限。 */
class CallBudget {
    caps;
    counts = new Map();
    constructor(caps) {
        this.caps = caps;
    }
    consume(cls) {
        const n = (this.counts.get(cls) ?? 0) + 1;
        if (n > (this.caps[cls] ?? 0))
            throw new BudgetExceeded(cls);
        this.counts.set(cls, n);
    }
    get total() {
        let t = 0;
        for (const v of this.counts.values())
            t += v;
        return t;
    }
}
async function callModel(ctx, cls, provider, prompt, what) {
    ctx.budget.consume(cls);
    ctx.events.push(`call:${cls}:${provider.name}`);
    try {
        const messages = [{ role: 'user', content: prompt }];
        return await provider.chat(messages);
    }
    catch (err) {
        const msg = err.message?.slice(0, 200) ?? 'unknown';
        ctx.parseErrors.push(`${what}: call failed (${msg})`);
        ctx.events.push(`call_failed:${cls}:${provider.name}`);
        return null;
    }
}
function parseJsonBlock(text, ctx, what) {
    if (text === null)
        return null;
    const raw = extractJsonBlock(text);
    if (raw === null)
        ctx.parseErrors.push(`${what}: no \`\`\`json block found`);
    return raw;
}
function withTimeout(p, ms) {
    let timer;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
/** Fisher-Yates 洗牌（protocol 层做，host.ts 保持纯函数无随机）。 */
function shuffled(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}
const LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
/** proposal 字段校验（§10 模型产出必填项）。失败 → 该参与者 excluded。 */
function validateProposalFields(raw, ctx, who) {
    const errs = [];
    const fail = (m) => {
        errs.push(m);
        return null;
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return fail('proposal must be an object');
    const p = raw;
    const str = (k, min, max, required) => {
        const v = p[k];
        if (v === undefined) {
            if (required)
                errs.push(`missing ${k}`);
            return null;
        }
        if (typeof v !== 'string') {
            errs.push(`${k} must be a string`);
            return null;
        }
        if (v.length < min || v.length > max) {
            errs.push(`${k} length ${v.length} out of [${min},${max}]`);
            return null;
        }
        return v;
    };
    const strArr = (k, maxItems, maxLen) => {
        const v = p[k];
        if (!Array.isArray(v)) {
            errs.push(`${k} must be an array`);
            return null;
        }
        if (v.length > maxItems) {
            errs.push(`${k} has ${v.length} items, cap ${maxItems}`);
            return null;
        }
        for (const x of v) {
            if (typeof x !== 'string' || x.length > maxLen) {
                errs.push(`${k} items must be strings ≤ ${maxLen} chars`);
                return null;
            }
        }
        return v;
    };
    const direction = str('direction', 1, 200, true);
    const proposal = str('proposal', 1, 20000, true);
    const goal = str('goal', 1, 1000, true);
    const constraints = strArr('constraints', 20, 2000);
    const keyActions = strArr('key_actions', 20, 2000);
    const numericConditions = strArr('numeric_conditions', 20, 2000);
    const appliesWhen = str('applies_when', 0, 2000, true);
    const notAppliesWhen = str('not_applies_when', 0, 2000, true);
    const summary = str('summary', 1, 2000, true);
    const confidence = p.confidence;
    if (confidence !== 'high' && confidence !== 'medium' && confidence !== 'low') {
        errs.push('confidence must be high|medium|low');
    }
    let keyRisks = null;
    if (!Array.isArray(p.key_risks)) {
        errs.push('key_risks must be an array');
    }
    else if (p.key_risks.length > 20) {
        errs.push('key_risks cap 20');
    }
    else {
        keyRisks = [];
        for (const r of p.key_risks) {
            const e = r;
            if (!e || typeof e.text !== 'string' || !e.text.trim() || e.text.length > 2000) {
                errs.push('key_risks[].text invalid');
                break;
            }
            if (!['blocker', 'major', 'minor'].includes(e.severity)) {
                errs.push('key_risks[].severity must be blocker|major|minor');
                break;
            }
            keyRisks.push({ text: e.text, severity: e.severity });
        }
    }
    if (errs.length > 0) {
        ctx.parseErrors.push(`phase1:${who}: ${errs.join('; ')}`);
        return null;
    }
    return {
        direction: direction,
        proposal: proposal,
        goal: goal,
        constraints: constraints,
        key_actions: keyActions,
        numeric_conditions: numericConditions,
        applies_when: appliesWhen ?? '',
        not_applies_when: notAppliesWhen ?? '',
        confidence: confidence,
        key_risks: keyRisks,
        summary: summary,
    };
}
export async function deliberateV2(topic, config, opts = {}) {
    const emit = opts.onEvent ?? (() => { });
    const startedAt = new Date().toISOString();
    const runId = opts.runId ?? `v2-${Date.now().toString(36)}`;
    const c2 = resolveConsensusV2Config(config.consensus_v2);
    validateConsensusV2Config(config.consensus_v2 ?? {});
    const parseErrors = [];
    const events = [`run_start:${runId}`];
    const phases = [];
    const degraded = [];
    const risks = [];
    // §7.3 预算：按请求清单设调用计数硬上限（N0 取配置 deliberator 数）。
    const N0 = Math.max(config.roles.deliberators.length, 2);
    const K = c2.K_select;
    const R = c2.refine_rounds;
    const budget = new CallBudget({
        phase1: N0,
        phase2: N0,
        tiebreak: 1,
        gray: 2,
        advocate: R * K,
        critic: R * K,
        fix: K,
        fixReview: K,
        substitute: K,
        select: 1,
        authorize: 1,
        confirm: N0 * (1 + c2.confirm_revote_max),
    });
    const ctx = { emit, parseErrors, events, budget, cfg: c2, topic, runId };
    const finish = (status, extra) => {
        const { stop_reason, ...rest } = extra;
        return {
            protocol_version: 'witan-consensus/v2',
            topic,
            status,
            consensus_level: null,
            stop_reason,
            conclusion: '',
            confidence: 'unknown',
            action_items: [],
            dissent: [],
            participants: [],
            degraded,
            phases,
            risks,
            parseErrors,
            callsMade: budget.total,
            audit: { events: [...events], chain_head: sha256Hex(canonicalize(events)) },
            startedAt,
            finishedAt: new Date().toISOString(),
            ...rest,
        };
    };
    const blocked = (reason, detail, stopReason = 'quorum_failed') => {
        emit(`blocked: ${reason} — ${detail}`);
        events.push(`blocked:${reason}`);
        return finish('blocked', { block_reason: reason, stop_reason: stopReason, conclusion: detail });
    };
    try {
        // ---- 准入：resolve deliberators + decider ----
        const needed = [...new Set([...config.roles.deliberators, config.roles.decider])];
        const resolved = await resolveParticipants(needed, config.participants, opts.createProvider);
        const available = new Map(resolved.filter((r) => r.status.available).map((r) => [r.id, r.provider]));
        for (const r of resolved.filter((r) => !r.status.available)) {
            degraded.push({ id: r.id, reason: r.status.reason, detail: r.status.detail });
            emit(`participant ${r.id} unavailable (${r.status.reason}), excluded`);
        }
        const deliberators = config.roles.deliberators
            .map((id) => ({ id, provider: available.get(id) }))
            .filter((x) => x.provider);
        const deciderProvider = available.get(config.roles.decider);
        if (!deciderProvider) {
            return blocked('provider_failure', `Decider "${config.roles.decider}" unavailable and no fallback is configured.`);
        }
        const deciderId = config.roles.decider;
        // ---- Phase 1：独立发言 ----
        emit('phase 1/6: independent proposals (blind)');
        const p1 = await Promise.all(deliberators.map(async ({ id, provider }) => {
            const text = await callModel(ctx, 'phase1', provider, PHASE1_PROMPT(topic), `phase1:${id}`);
            const data = validateProposalFields(parseJsonBlock(text, ctx, `phase1:${id}`), ctx, id);
            return { id, data };
        }));
        const okP1 = p1.filter((x) => x.data);
        if (okP1.length === 0) {
            phases.push({ phase: 'phase1', status: 'failed', detail: 'all proposals failed' });
            return blocked('provider_failure', 'All Phase 1 proposals failed.');
        }
        phases.push({
            phase: 'phase1',
            status: okP1.length === p1.length ? 'ok' : 'partial',
            detail: `${okP1.length}/${p1.length} proposals`,
        });
        // 信封：proposal_id + 风险 ID/键
        const proposals = okP1.map((x, i) => {
            const proposal_id = `p-${String(i + 1).padStart(2, '0')}`;
            const riskRecs = x.data.key_risks.map((r, j) => ({
                source_risk_id: `r-${proposal_id}-${j + 1}`,
                risk_key: riskKey(r.text),
                text: r.text,
                severity: r.severity,
                status: 'open',
                origin: proposal_id,
            }));
            risks.push(...riskRecs);
            return { proposal_id, author: x.id, data: x.data, risks: riskRecs };
        });
        const proposalById = new Map(proposals.map((p) => [p.proposal_id, p]));
        // ---- 冻结 E + quorum 准入 ----
        const E = proposals.map((p) => p.author);
        const W_E = E.length; // 等权
        const q = checkQuorum(E.length, E.length, c2.quorum_min);
        if (!q.ok) {
            phases.push({ phase: 'admission', status: 'failed', detail: q.reason });
            return blocked('quorum_not_met', q.reason);
        }
        events.push(`frozen_E:${E.join(',')}`);
        // ---- Phase 2：摘要盲投 ----
        emit('phase 2/6: blind ballot on summaries');
        const ballotResults = await Promise.all(proposals.map(async (p) => {
            // 每人独立的匿名标签映射（含自己；prompt 禁止自投）
            const others = shuffled(proposals.map((x) => x.proposal_id));
            const labelToProposal = new Map();
            others.forEach((pid, i) => labelToProposal.set(LABELS[i], pid));
            const ownLabel = [...labelToProposal.entries()].find(([, pid]) => pid === p.proposal_id)[0];
            const materials = others.map((pid) => {
                const env = proposalById.get(pid);
                return {
                    label: [...labelToProposal.entries()].find(([, v]) => v === pid)[0],
                    summary: env.data.summary,
                    keyRisks: env.data.key_risks.map((r) => `${r.text} (${r.severity})`).join('; ') || '无',
                    appliesWhen: env.data.applies_when || '未声明',
                    notAppliesWhen: env.data.not_applies_when || '未声明',
                };
            });
            const provider = available.get(p.author);
            const text = await callModel(ctx, 'phase2', provider, PHASE2_PROMPT(topic, materials, ownLabel, c2.k_top), `phase2:${p.author}`);
            const raw = parseJsonBlock(text, ctx, `phase2:${p.author}`);
            const check = validateBallot(raw, {
                voterId: p.author,
                ownProposalId: p.proposal_id,
                labelToProposal,
                kTop: c2.k_top,
            });
            if (!check.ok) {
                ctx.parseErrors.push(`phase2:${p.author}: invalid ballot (${check.errors.join('; ')})`);
                ctx.events.push(`invalid_ballot:${p.author}`);
                return null;
            }
            return check.ballot;
        }));
        const validBallots = ballotResults.filter((b) => b !== null);
        const q2 = checkQuorum(E.length, validBallots.length, c2.quorum_min);
        if (!q2.ok) {
            phases.push({ phase: 'phase2', status: 'failed', detail: q2.reason });
            return blocked('quorum_not_met', q2.reason);
        }
        const validVotes = validBallots.filter((b) => b.rankedIds.length > 0).length;
        phases.push({ phase: 'phase2', status: validBallots.length === E.length ? 'ok' : 'partial', detail: `${validBallots.length}/${E.length} valid ballots` });
        // 聚合 + 多数保护 + K_eff
        let agg = aggregateBallots(validBallots);
        let ranked = rankCandidates(agg);
        const supported = ranked.filter((c) => c.top1 > 0).length;
        if (supported === 0) {
            phases.push({ phase: 'phase2', status: 'failed', detail: 'no supported candidates' });
            return blocked('no_candidates', 'No candidate received any top-1 vote.');
        }
        const K_eff = Math.min(c2.K_select, supported);
        const protectedSet = majorityProtected(ranked, validVotes);
        // 边界平票：取前 K_eff 时若平票组横跨边界 → decider 裁决（有界 1 次）
        let selected = ranked.slice(0, K_eff);
        {
            const boundary = ranked[K_eff];
            const lastIn = selected[selected.length - 1];
            const straddles = boundary !== undefined && lastIn !== undefined &&
                boundary.top1 === lastIn.top1 && boundary.score === lastIn.score && boundary.proposalId !== lastIn.proposalId;
            if (straddles) {
                const tied = ranked.filter((c) => c.top1 === lastIn.top1 && c.score === lastIn.score).map((c) => c.proposalId);
                emit(`tie at selection boundary (${tied.join(',')}), decider tie-break`);
                const text = await callModel(ctx, 'tiebreak', deciderProvider, TIEBREAK_PROMPT(topic, tied), 'phase2:tiebreak');
                const raw = parseJsonBlock(text, ctx, 'phase2:tiebreak');
                const ordered = raw?.ordered_ids;
                const isPermutation = Array.isArray(ordered) && ordered.length === tied.length &&
                    new Set(ordered).size === tied.length && ordered.every((id) => tied.includes(id));
                if (isPermutation) {
                    const orderIdx = new Map(ordered.map((id, i) => [id, i]));
                    ranked = [...ranked].sort((a, b) => {
                        const ta = tied.includes(a.proposalId);
                        const tb = tied.includes(b.proposalId);
                        if (ta && tb)
                            return orderIdx.get(a.proposalId) - orderIdx.get(b.proposalId);
                        return 0; // stable sort keeps other relative order
                    });
                    selected = ranked.slice(0, K_eff);
                }
                else {
                    // 失败 → 保留全部并列（实际候选数可超 K；预算按候选池覆盖）
                    ctx.parseErrors.push('phase2:tiebreak failed or invalid, keeping all tied');
                    const tiedSet = new Set(tied);
                    selected = ranked.filter((c) => ranked.indexOf(c) < K_eff || tiedSet.has(c.proposalId));
                }
            }
        }
        // 多数保护断言：>50% 的方向必须在选中集内
        for (const pid of protectedSet) {
            if (!selected.some((c) => c.proposalId === pid)) {
                const found = ranked.find((c) => c.proposalId === pid);
                selected.push(found);
                ctx.events.push(`majority_protected_kept:${pid}`);
            }
        }
        events.push(`selected:${selected.map((c) => c.proposalId).join(',')}`);
        // ---- Phase 3：去重合并 ----
        emit('phase 3/6: dedup & merge');
        const embedding = opts.embedding ?? new NullEmbeddingProvider();
        const directions = [];
        // proposal_id → direction_id 映射（Phase 3 块内填充，Phase 4/5 复用）
        const dirIndex = new Map();
        const dirOf = (pid) => dirIndex.get(pid) ?? pid;
        {
            const selectedIds = selected.map((c) => c.proposalId);
            // cluster：按排名顺序，新成员须与簇内全部成员通过等价检查
            const clusters = []; // proposal_id 簇
            const decided = new Map(); // pairKey -> verdict 缓存
            const pairKey = (a, b) => [a, b].sort().join('|');
            // embedding 提名
            let sims = new Map();
            const vectors = await embedding.embed(selectedIds.map((pid) => proposalById.get(pid).data.proposal));
            if (vectors === null) {
                events.push('dedup: embedding unavailable, conservative no-merge');
                if (c2.dedup_strict) {
                    phases.push({ phase: 'phase3', status: 'failed', detail: 'embedding unavailable in strict mode' });
                    return blocked('provider_failure', 'Embedding unavailable (dedup_strict=true).');
                }
            }
            else {
                for (let i = 0; i < selectedIds.length; i++) {
                    for (let j = i + 1; j < selectedIds.length; j++) {
                        sims.set(pairKey(selectedIds[i], selectedIds[j]), cosineSim(vectors[i], vectors[j]));
                    }
                }
            }
            const blockerKeysOf = (pid) => {
                const env = proposalById.get(pid);
                return new Set(env.risks.filter((r) => r.severity === 'blocker').map((r) => r.risk_key));
            };
            // 灰区对收集
            const grayPairs = [];
            const tryMerge = async (a, b) => {
                const key = pairKey(a, b);
                if (decided.has(key))
                    return decided.get(key) === 'same';
                const sim = sims.get(key) ?? 0;
                if (sim >= c2.dedup_tau_auto) {
                    const envA = proposalById.get(a);
                    const envB = proposalById.get(b);
                    const chk = structuralEquivalent(envA.data, envB.data, blockerKeysOf(a), blockerKeysOf(b));
                    const same = chk.equivalent;
                    decided.set(key, same ? 'same' : 'different');
                    events.push(`dedup:auto:${key}:${same ? 'same' : 'different'}:${chk.problems.join('|') || 'ok'}`);
                    return same;
                }
                if (sim >= c2.dedup_tau_low) {
                    grayPairs.push([a, b]);
                    return false; // 待灰区裁决
                }
                decided.set(key, 'different');
                return false;
            };
            for (const pid of selectedIds) {
                let placed = false;
                for (const cluster of clusters) {
                    // 须与簇内全部成员通过等价检查
                    let okAll = true;
                    for (const member of cluster) {
                        if (!(await tryMerge(pid, member))) {
                            okAll = false;
                            break;
                        }
                    }
                    if (okAll) {
                        cluster.push(pid);
                        placed = true;
                        break;
                    }
                }
                if (!placed)
                    clusters.push([pid]);
            }
            // 灰区批量裁决（计入 max_pairs 上限）
            if (grayPairs.length > 0) {
                if (grayPairs.length > c2.max_pairs) {
                    events.push(`dedup: gray pairs ${grayPairs.length} exceed max_pairs ${c2.max_pairs}, conservative no-merge`);
                }
                else {
                    const pairs = grayPairs.map(([a, b], i) => ({
                        pairId: `pair-${i + 1}`,
                        aText: proposalById.get(a).data.proposal.slice(0, 4000),
                        bText: proposalById.get(b).data.proposal.slice(0, 4000),
                        a, b,
                    }));
                    const text = await callModel(ctx, 'gray', deciderProvider, GRAY_ZONE_PROMPT(pairs.map(({ pairId, aText, bText }) => ({ pairId, aText, bText }))), 'phase3:gray');
                    const raw = parseJsonBlock(text, ctx, 'phase3:gray');
                    const verdicts = raw?.verdicts ?? {};
                    for (const p of pairs) {
                        const v = verdicts[p.pairId];
                        const key = pairKey(p.a, p.b);
                        if (v === 'same' || v === 'different') {
                            decided.set(key, v);
                        }
                        else {
                            decided.set(key, 'uncertain'); // uncertain/非法 → 不合并
                        }
                        events.push(`dedup:gray:${key}:${decided.get(key)}`);
                    }
                    // 灰区 same 的对：按簇规则重跑归属（简化：仅当双方当前各为单元素簇且通过全成员检查时合并）
                    // 为保持确定性，这里只做第二轮簇遍历
                    const flat = clusters.flat();
                    clusters.length = 0;
                    for (const pid of selectedIds.filter((id) => flat.includes(id))) {
                        let placed = false;
                        for (const cluster of clusters) {
                            const okAll = cluster.every((m) => decided.get(pairKey(pid, m)) === 'same');
                            if (okAll && cluster.length > 0) {
                                cluster.push(pid);
                                placed = true;
                                break;
                            }
                        }
                        if (!placed)
                            clusters.push([pid]);
                    }
                }
            }
            // 建 direction（填充外层 dirIndex）
            clusters.forEach((members, i) => {
                const direction_id = `d-${String(i + 1).padStart(2, '0')}`;
                const scored = members.map((pid) => {
                    const c = ranked.find((x) => x.proposalId === pid);
                    return { proposalId: pid, top1: c.top1, score: c.score };
                });
                const representative = selectRepresentative(scored);
                const rep = proposalById.get(representative);
                const coAuthors = members.filter((m) => m !== representative).map((m) => proposalById.get(m).author);
                for (const m of members)
                    dirIndex.set(m, direction_id);
                const c0 = scored[0];
                directions.push({
                    direction_id,
                    members,
                    representative,
                    merged_from: members.filter((m) => m !== representative),
                    co_authors: [...new Set(coAuthors)],
                    top1: members.reduce((t, m) => t + (ranked.find((x) => x.proposalId === m)?.top1 ?? 0), 0),
                    score: c0 ? Math.max(...scored.map((s) => s.score)) : 0,
                });
                void rep;
            });
            // 补位：方向数 < K_eff 时按原排名补
            if (directions.length < K_eff) {
                for (const c of ranked) {
                    if (directions.length >= K_eff)
                        break;
                    if (dirIndex.has(c.proposalId))
                        continue;
                    const direction_id = `d-${String(directions.length + 1).padStart(2, '0')}`;
                    dirIndex.set(c.proposalId, direction_id);
                    directions.push({
                        direction_id,
                        members: [c.proposalId],
                        representative: c.proposalId,
                        merged_from: [],
                        co_authors: [],
                        top1: c.top1,
                        score: c.score,
                    });
                    events.push(`backfill:${c.proposalId}->${direction_id}`);
                }
            }
            // top1/score 按合并后重算（主分映射一次，次分取 max）
            agg = aggregateBallots(validBallots, dirOf);
            for (const d of directions) {
                const s = agg.get(d.direction_id);
                d.top1 = s?.top1 ?? 0;
                d.score = s?.score ?? 0;
            }
            directions.sort((a, b) => b.top1 - a.top1 || b.score - a.score);
        }
        phases.push({ phase: 'phase3', status: 'ok', detail: `${directions.length} directions` });
        const M = directions.length;
        if (M === 0) {
            return blocked('no_candidates', 'No directions survived Phase 3.');
        }
        const dirById = new Map(directions.map((d) => [d.direction_id, d]));
        // ---- Phase 4：定向精修 ----
        emit(`phase 4/6: refine ${M} direction(s)`);
        const authorOf = (pid) => proposalById.get(pid).author;
        const refined = new Map();
        const directionBlocked = new Set();
        for (const d of directions) {
            const repEnv = proposalById.get(d.representative);
            // 主张者：原作者；候补：给它 top1 票中分数最高者；再无则 host 指定合资格非作者
            let advocateId = repEnv.author;
            let advocateMarked = '';
            const providerOf = (id) => available.get(id);
            if (!providerOf(advocateId)) {
                const scorers = validBallots
                    .filter((b) => b.rankedIds[0] && dirOf(b.rankedIds[0]) === d.direction_id)
                    .sort((a, b) => (b.scoresById[d.representative] ?? 0) - (a.scoresById[d.representative] ?? 0));
                const cand = scorers.find((b) => providerOf(b.voter) && b.voter !== advocateId);
                if (cand) {
                    advocateId = cand.voter;
                    advocateMarked = ' (substitute)';
                }
                else {
                    const fallback = E.find((id) => providerOf(id) && id !== advocateId);
                    if (!fallback) {
                        directionBlocked.add(d.direction_id);
                        ctx.events.push(`direction_blocked:${d.direction_id}:no_advocate`);
                        continue;
                    }
                    advocateId = fallback;
                    advocateMarked = ' (host-designated)';
                }
            }
            const advocateProvider = providerOf(advocateId);
            // 批评者：排除主张者/原作者/co_authors；首选真实不同偏好者
            const excludedCritics = new Set([advocateId, repEnv.author, ...d.co_authors]);
            const eligibleCritics = E.filter((id) => providerOf(id) && !excludedCritics.has(id));
            const dirTop1Voters = new Set(validBallots.filter((b) => b.rankedIds[0] && dirOf(b.rankedIds[0]) === d.direction_id).map((b) => b.voter));
            const scoredCritics = eligibleCritics
                .map((id) => {
                const b = validBallots.find((x) => x.voter === id);
                const votedOther = b ? b.rankedIds.length > 0 && !dirTop1Voters.has(id) : false;
                const scoreOnDir = b ? Math.max(...d.members.map((m) => b.scoresById[m] ?? -1)) : -1;
                return { id, votedOther, scoreOnDir };
            })
                .sort((a, b) => Number(b.votedOther) - Number(a.votedOther) || a.scoreOnDir - b.scoreOnDir || (a.id < b.id ? -1 : 1));
            let criticId = null;
            let criticIndependent = false;
            if (scoredCritics.length > 0) {
                const pick = scoredCritics[0];
                criticId = pick.id;
                criticIndependent = !pick.votedOther; // 非真实反对者 → 标记 independent_reviewer
            }
            let peerReview = 'ok';
            if (!criticId) {
                peerReview = 'skipped_unavailable';
                if (c2.require_peer_review) {
                    directionBlocked.add(d.direction_id);
                    ctx.events.push(`direction_blocked:${d.direction_id}:no_critic`);
                    continue;
                }
                emit(`direction ${d.direction_id}: no independent critic, peer review skipped (marked)`);
            }
            const criticProvider = criticId ? providerOf(criticId) : null;
            const riskText = (list) => list.map((r) => `- ${r.source_risk_id} [${r.severity}/${r.status}]: ${r.text}`).join('\n') || '(无)';
            const dirRisks = () => risks.filter((r) => d.members.some((m) => r.origin === m || r.origin === d.direction_id));
            for (let round = 1; round <= R; round++) {
                // 主张者草案
                const draftText = await callModel(ctx, 'advocate', advocateProvider, ADVOCATE_PROMPT(topic, repEnv.data.direction, repEnv.data.proposal, riskText(dirRisks())), `phase4:${d.direction_id}:advocate`);
                const draftRaw = parseJsonBlock(draftText, ctx, `phase4:${d.direction_id}:advocate`);
                if (!draftRaw || !Array.isArray(draftRaw.action_items)) {
                    ctx.parseErrors.push(`phase4:${d.direction_id}: invalid advocate draft`);
                    directionBlocked.add(d.direction_id);
                    break;
                }
                const draftActions = draftRaw.action_items.slice(0, 20).map((a, i) => ({
                    id: typeof a.id === 'string' && a.id ? a.id : `a-${i + 1}`,
                    text: String(a.text ?? ''),
                    owner: String(a.owner ?? 'executor'),
                    risk_refs: Array.isArray(a.risk_refs) ? a.risk_refs.filter((x) => typeof x === 'string') : [],
                }));
                // 草案中的风险处理意见 → 台账
                if (Array.isArray(draftRaw.residual_risks)) {
                    for (const rr of draftRaw.residual_risks) {
                        const rec = risks.find((x) => x.source_risk_id === rr.source_risk_id);
                        if (rec && rr.handling) {
                            rec.handling = String(rr.handling);
                            rec.actor = advocateId;
                        }
                    }
                }
                // 批评者审查（无批评者则跳过）
                let unresolved = dirRisks().filter((r) => r.severity === 'blocker' && r.status === 'open').map((r) => r.source_risk_id);
                if (criticProvider) {
                    const reviewText = await callModel(ctx, 'critic', criticProvider, CRITIC_PROMPT(topic, repEnv.data.direction, draftActions.map((a) => `- ${a.id}: ${a.text} (owner: ${a.owner})`).join('\n'), riskText(dirRisks()), criticIndependent), `phase4:${d.direction_id}:critic`);
                    const review = parseJsonBlock(reviewText, ctx, `phase4:${d.direction_id}:critic`);
                    if (!review) {
                        ctx.parseErrors.push(`phase4:${d.direction_id}: invalid critic review`);
                    }
                    else {
                        // 新增风险并入统一台账
                        for (const nr of review.new_risks ?? []) {
                            if (!nr || typeof nr.text !== 'string' || !['blocker', 'major', 'minor'].includes(nr.severity))
                                continue;
                            const sid = `r-${d.direction_id}-n${risks.length + 1}`;
                            risks.push({
                                source_risk_id: sid,
                                risk_key: riskKey(nr.text),
                                text: nr.text,
                                severity: nr.severity,
                                status: 'open',
                                origin: d.direction_id,
                                actor: criticId,
                            });
                            if (nr.severity === 'blocker')
                                unresolved.push(sid);
                        }
                        const claimed = (review.blocking_unresolved ?? []).filter((x) => typeof x === 'string');
                        // 批评者确认的 mitigated：其 handling 已在草案中给出 → 标记需复核
                        unresolved = [...new Set([...unresolved, ...claimed])].filter((id) => risks.some((r) => r.source_risk_id === id && r.status === 'open'));
                    }
                    // 至多一次修正
                    if (unresolved.length > 0) {
                        emit(`direction ${d.direction_id}: ${unresolved.length} blocking risk(s), one fix round`);
                        const fixText = await callModel(ctx, 'fix', advocateProvider, FIX_PROMPT(topic, repEnv.data.direction, `未解决阻断风险: ${unresolved.join(', ')}`), `phase4:${d.direction_id}:fix`);
                        const fixRaw = parseJsonBlock(fixText, ctx, `phase4:${d.direction_id}:fix`);
                        if (fixRaw && Array.isArray(fixRaw.action_items)) {
                            draftActions.length = 0;
                            fixRaw.action_items.slice(0, 20).forEach((a, i) => {
                                draftActions.push({
                                    id: typeof a.id === 'string' && a.id ? a.id : `a-${i + 1}`,
                                    text: String(a.text ?? ''),
                                    owner: String(a.owner ?? 'executor'),
                                    risk_refs: Array.isArray(a.risk_refs) ? a.risk_refs.filter((x) => typeof x === 'string') : [],
                                });
                            });
                        }
                        // 批评者有界复核（非主张者本人）
                        const reText = await callModel(ctx, 'fixReview', criticProvider, CRITIC_PROMPT(topic, repEnv.data.direction, draftActions.map((a) => `- ${a.id}: ${a.text}`).join('\n'), riskText(dirRisks()), criticIndependent), `phase4:${d.direction_id}:fixReview`);
                        const re = parseJsonBlock(reText, ctx, `phase4:${d.direction_id}:fixReview`);
                        const stillOpen = (re?.blocking_unresolved ?? []).filter((x) => typeof x === 'string');
                        // mitigated 确认：批评者 verdict=pass 且 handling 已给 → 非作者确认
                        if (re?.verdict === 'pass') {
                            for (const rid of unresolved) {
                                const rec = risks.find((r) => r.source_risk_id === rid);
                                if (rec && rec.handling) {
                                    rec.status = 'mitigated';
                                    rec.decided_by = criticId;
                                }
                            }
                            unresolved = stillOpen.filter((id) => risks.some((r) => r.source_risk_id === id && r.status === 'open'));
                        }
                        else {
                            unresolved = stillOpen.length > 0 ? stillOpen : unresolved;
                        }
                    }
                }
                if (unresolved.length > 0) {
                    directionBlocked.add(d.direction_id);
                    ctx.events.push(`direction_blocked:${d.direction_id}:unresolved_blockers:${unresolved.join(',')}`);
                    emit(`direction ${d.direction_id} blocked: unresolved blockers`);
                }
                else {
                    refined.set(d.direction_id, {
                        actions: draftActions,
                        conclusion: repEnv.data.direction,
                    });
                }
                void advocateMarked;
                void peerReview;
                break; // R 轮：默认 1 轮即收敛检查点（收敛即停）
            }
        }
        const viable = directions.filter((d) => !directionBlocked.has(d.direction_id));
        phases.push({
            phase: 'phase4',
            status: viable.length === M ? 'ok' : viable.length > 0 ? 'partial' : 'failed',
            detail: `${viable.length}/${M} directions viable`,
        });
        if (viable.length === 0) {
            return blocked('no_candidates', 'All directions blocked in Phase 4 (unresolved blocking risks).', 'no_actionable_issues');
        }
        // ---- Phase 5：收敛判定 ----
        emit('phase 5/6: convergence');
        // required_dissent_ids（§6）：filtered≥70% ∪ 最终被否决 − 被合并
        const winnerTop1 = Math.max(...viable.map((d) => d.top1), 0);
        const filteredTop1 = new Map();
        for (const c of ranked) {
            const did = dirOf(c.proposalId);
            if (!viable.some((d) => d.direction_id === did))
                filteredTop1.set(c.proposalId, c.top1);
        }
        const mergedIds = new Set();
        for (const d of directions)
            for (const m of d.merged_from)
                mergedIds.add(m);
        // 最终被否决 = viable 之外且非 merged 的方向（M>1 时 decider 会产生；先占位）
        let finalRejected = [];
        const requiredIds = () => requiredDissentIds({ filteredTop1, winnerTop1, finalRejected, mergedIds });
        let selectedDirectionId;
        let decisionRationale;
        let finalPkg;
        let assembledBy;
        if (viable.length === 1) {
            // M=1：跳过竞争，不跳过组装 —— host 组装（R2-02）
            const d = viable[0];
            const r = refined.get(d.direction_id);
            selectedDirectionId = d.direction_id;
            decisionRationale = '唯一候选，免竞争';
            assembledBy = 'host';
            finalPkg = {
                conclusion: r.conclusion,
                actions: r.actions,
                confidence: 'high',
            };
            // host 从 ballot reasons 合成 dissent（无 decider 调用）
            finalRejected = [];
            emit('phase 5: single direction, host-assembled package');
        }
        else {
            const evidence = requiredIds()
                .map((pid) => {
                const env = proposalById.get(pid);
                if (!env)
                    return null;
                return `--- ${pid}（${env.data.direction}）---\n${env.data.summary}`;
            })
                .filter(Boolean)
                .join('\n\n') || '(无受保护异议)';
            const text = await callModel(ctx, 'select', deciderProvider, DECIDER_SELECT_PROMPT(topic, viable.map((d) => {
                const r = refined.get(d.direction_id);
                return {
                    id: d.direction_id,
                    direction: r.conclusion,
                    actions: r.actions.map((a) => `- ${a.id}: ${a.text} (owner: ${a.owner})`).join('\n'),
                    top1: d.top1,
                    score: d.score,
                };
            }), evidence), 'phase5:decider');
            const raw = parseJsonBlock(text, ctx, 'phase5:decider');
            if (!raw) {
                phases.push({ phase: 'phase5', status: 'failed', detail: 'decider output unparseable' });
                return blocked('provider_failure', 'Decider output unparseable in Phase 5.');
            }
            if (raw.undecidable) {
                phases.push({ phase: 'phase5', status: 'failed', detail: 'decider undecidable' });
                events.push('decider:undecidable');
                return finish('deadlock', {
                    block_reason: 'undecidable',
                    stop_reason: 'undecidable',
                    conclusion: String(raw.undecidable_reason ?? 'decider 明确无法裁决'),
                    participants: E,
                });
            }
            const selId = raw.selected_direction_id;
            if (typeof selId !== 'string' || !viable.some((d) => d.direction_id === selId)) {
                phases.push({ phase: 'phase5', status: 'failed', detail: 'decider selected unknown direction' });
                return blocked('validation_failed', 'Decider selected an unknown direction.');
            }
            selectedDirectionId = selId;
            finalRejected = viable.filter((d) => d.direction_id !== selId).map((d) => d.direction_id);
            const pkg = raw.final_action_package ?? {};
            const actionsRaw = Array.isArray(pkg.action_items) ? pkg.action_items : [];
            finalPkg = {
                conclusion: String(pkg.conclusion ?? ''),
                actions: actionsRaw.slice(0, 30).map((a, i) => {
                    const e = a;
                    return {
                        id: typeof e.id === 'string' && e.id ? e.id : `a-${i + 1}`,
                        text: String(e.text ?? ''),
                        owner: String(e.owner ?? 'executor'),
                        risk_refs: Array.isArray(e.risk_refs) ? e.risk_refs.filter((x) => typeof x === 'string') : [],
                    };
                }),
                confidence: ['high', 'medium', 'low'].includes(pkg.confidence)
                    ? pkg.confidence : 'medium',
            };
            decisionRationale = String(raw.decision_rationale ?? '');
            if (decisionRationale.length < 50) {
                ctx.parseErrors.push('phase5: decision_rationale < 50 chars');
            }
            assembledBy = deciderId;
            // decider 的 dissent 覆盖校验（§6）
            const got = new Set((Array.isArray(raw.dissent) ? raw.dissent : [])
                .filter((x) => x && typeof x.direction_id === 'string')
                .map((x) => x.direction_id));
            const need = requiredIds();
            const missing = need.filter((id) => !got.has(id));
            // dissent 引用归属校验：strongest_argument_ref 须归属该方向
            const dissentItems = [];
            for (const x of (Array.isArray(raw.dissent) ? raw.dissent : [])) {
                if (typeof x.direction_id !== 'string' || typeof x.strongest_argument_ref !== 'string' ||
                    typeof x.rejected_because !== 'string' || !x.rejected_because.trim()) {
                    ctx.parseErrors.push(`phase5: dissent item malformed for ${x.direction_id}`);
                    continue;
                }
                dissentItems.push({
                    direction_id: x.direction_id,
                    strongest_argument_ref: x.strongest_argument_ref,
                    rejected_because: x.rejected_because,
                });
            }
            if (missing.length > 0) {
                phases.push({ phase: 'phase5', status: 'failed', detail: `dissent missing: ${missing.join(',')}` });
                return blocked('validation_failed', `Decider dissent missing required ids: ${missing.join(', ')}.`);
            }
            // 暂存 dissent（Phase 6 输出用）
            ctx._dissent = dissentItems;
        }
        phases.push({ phase: 'phase5', status: 'ok', detail: `selected ${selectedDirectionId} (assembled by ${assembledBy})` });
        // M=1 时 host 合成 dissent（requiredIds 可能为空； filtered 异议仍需记录）
        let dissentItems = ctx._dissent ?? [];
        if (viable.length === 1) {
            dissentItems = [];
            for (const pid of requiredIds()) {
                const env = proposalById.get(pid);
                const reasonTexts = validBallots
                    .flatMap((b) => Object.entries(b.reasonsById).filter(([id]) => id === pid).map(([, t]) => t));
                dissentItems.push({
                    direction_id: pid,
                    strongest_argument_ref: reasonTexts.length > 0 ? `ballot:reason:${pid}` : `proposal:${pid}:goal`,
                    rejected_because: `唯一候选方向 ${selectedDirectionId} 胜出；该方向初投未获多数支持。${reasonTexts[0] ? `其最强论点：${reasonTexts[0]}` : `其目标：${env?.data.goal ?? ''}`}`,
                });
            }
        }
        // 最终包版本 + 哈希
        let materialVersion = 1;
        const packagePayload = () => ({
            selected_direction_id: selectedDirectionId,
            conclusion: finalPkg.conclusion,
            action_items: finalPkg.actions,
            confidence: finalPkg.confidence,
            risks: risks
                .filter((r) => r.status !== 'rejected')
                .map((r) => ({ id: r.source_risk_id, severity: r.severity, status: r.status })),
        });
        let material_hash = materialHash(materialVersion, packagePayload());
        events.push(`package:v${materialVersion}:${material_hash}`);
        // ---- Phase 6：最终确认 ----
        emit('phase 6/6: final confirmation');
        const selectedDir = dirById.get(selectedDirectionId);
        const selectedAuthor = proposalById.get(selectedDir.representative).author;
        let confirmRound = 0;
        let revotesUsed = 0;
        let finalA = 0;
        let respondents = 0;
        let accepts = [];
        // 单轮确认：确认记录=(run_id, round, material_hash, voter)；同一轮同一人只计一次；
        // 超时=缺席（非 accept 非 abstain）；迟到响应只入审计，不改变结果
        const runConfirmation = async () => {
            confirmRound++;
            const pkgText = [
                `结论：${finalPkg.conclusion}`,
                '行动：',
                ...finalPkg.actions.map((a) => `- ${a.id}: ${a.text} (owner: ${a.owner})`),
                `版本：v${materialVersion} ${material_hash}`,
            ].join('\n');
            const riskText = risks
                .filter((r) => r.status === 'open')
                .map((r) => `- ${r.source_risk_id} [${r.severity}]: ${r.text}`)
                .join('\n') || '(无未解决风险)';
            const results = await Promise.all(E.map(async (voter) => {
                const provider = available.get(voter);
                if (!provider)
                    return { voter, res: null };
                const text = await withTimeout((async () => {
                    try {
                        ctx.budget.consume('confirm');
                        return await provider.chat([{ role: 'user', content: CONFIRM_PROMPT(topic, pkgText, material_hash, riskText) }]);
                    }
                    catch {
                        return null;
                    }
                })(), c2.confirm_window_ms);
                if (text === null) {
                    ctx.events.push(`confirm_timeout:${voter}:r${confirmRound}`);
                    return { voter, res: null };
                }
                const raw = parseJsonBlock(text, ctx, `phase6:${voter}`);
                if (!raw || !['accept', 'reject', 'abstain'].includes(raw.vote)) {
                    ctx.parseErrors.push(`phase6:${voter}: invalid confirmation`);
                    return { voter, res: null };
                }
                return {
                    voter,
                    res: raw,
                };
            }));
            const seen = new Set();
            let A = 0;
            let resp = 0;
            const acc = [];
            const newBlockers = [];
            for (const { voter, res } of results) {
                if (seen.has(voter) || !res)
                    continue;
                seen.add(voter);
                resp++;
                if (res.vote === 'accept') {
                    A++;
                    acc.push(voter);
                }
                for (const nr of res.new_risks ?? []) {
                    if (!nr || typeof nr.text !== 'string' || !['blocker', 'major', 'minor'].includes(nr.severity))
                        continue;
                    const sid = `r-confirm-r${confirmRound}-${risks.length + 1}`;
                    risks.push({
                        source_risk_id: sid,
                        risk_key: riskKey(nr.text),
                        text: nr.text,
                        severity: nr.severity,
                        status: 'open',
                        origin: `confirmation:r${confirmRound}`,
                        actor: voter,
                    });
                    if (nr.severity === 'blocker')
                        newBlockers.push(sid);
                }
            }
            return { tally: { A, respondents: resp, accepts: acc }, newBlockers };
        };
        // 有界修订（§4.7.2）：主张者修订 → 批评者复核（Phase 4 规则）；调用失败 → false
        const reviseForBlockers = async (blockerIds) => {
            const blockerRisks = blockerIds
                .map((id) => risks.find((r) => r.source_risk_id === id))
                .filter((r) => !!r && r.status === 'open');
            if (blockerRisks.length === 0)
                return true;
            const advocateId = selectedAuthor;
            const criticId = E[(E.indexOf(advocateId) + 1) % E.length];
            const advProvider = available.get(advocateId);
            const criProvider = available.get(criticId);
            if (!advProvider || !criProvider || advocateId === criticId) {
                ctx.parseErrors.push('phase6: revision roles unavailable');
                return false;
            }
            const draftText = [
                `结论：${finalPkg.conclusion}`,
                '行动：',
                ...finalPkg.actions.map((a) => `- ${a.id}: ${a.text} (owner: ${a.owner})`),
            ].join('\n');
            const blockerText = blockerRisks.map((r) => `- ${r.source_risk_id}: ${r.text}`).join('\n');
            const revText = await callModel(ctx, 'fix', advProvider, FIX_PROMPT(topic, selectedDirectionId, `当前行动包：
${draftText}

确认轮中新发现的阻断风险（必须处理）：
${blockerText}`), 'phase6:revise');
            const revRaw = parseJsonBlock(revText, ctx, 'phase6:revise');
            if (!revRaw)
                return false;
            // 主张者的修订先生效（action_items），再交批评者复核
            const revisedActions = Array.isArray(revRaw.action_items) && revRaw.action_items.length > 0
                ? revRaw.action_items.slice(0, 30).map((a, i) => ({
                    id: typeof a.id === 'string' && a.id ? a.id : `a-${i + 1}`,
                    text: String(a.text ?? ''),
                    owner: typeof a.owner === 'string' && a.owner ? a.owner : 'executor',
                    risk_refs: Array.isArray(a.risk_refs)
                        ? a.risk_refs.filter((x) => typeof x === 'string') : [],
                }))
                : finalPkg.actions;
            const revisedDraftText = [
                `结论：${finalPkg.conclusion}`,
                '行动：',
                ...revisedActions.map((a) => `- ${a.id}: ${a.text} (owner: ${a.owner})`),
            ].join('\n');
            const critText = await callModel(ctx, 'fixReview', criProvider, CRITIC_PROMPT(topic, selectedDirectionId, revisedDraftText, blockerText, false), 'phase6:review');
            const critRaw = parseJsonBlock(critText, ctx, 'phase6:review');
            // 批评者新发现的风险并入台账
            for (const nr of critRaw?.new_risks ?? []) {
                if (!nr || typeof nr.text !== 'string' || !['blocker', 'major', 'minor'].includes(nr.severity))
                    continue;
                risks.push({
                    source_risk_id: `r-review-r${confirmRound}-${risks.length + 1}`,
                    risk_key: riskKey(nr.text), text: nr.text,
                    severity: nr.severity, status: 'open',
                    origin: `confirmation-revision:r${confirmRound}`, actor: criticId,
                });
            }
            const stillUnresolved = new Set((critRaw?.blocking_unresolved ?? []).filter((x) => typeof x === 'string'));
            // 修订生效
            finalPkg.actions = revisedActions;
            // 主张者给出的 handling 先记到台账（仅记录，不关闭）
            for (const rh of revRaw.risk_handling ?? []) {
                if (typeof rh.risk_id !== 'string' || typeof rh.handling !== 'string' || !rh.handling.trim())
                    continue;
                const rec = risks.find((r) => r.source_risk_id === rh.risk_id);
                if (rec && rec.status === 'open') {
                    rec.handling = rh.handling;
                    rec.actor = advocateId;
                }
            }
            // 阻断风险关闭：handling 已给 + 批评者 pass + 批评者未列为未解决 → mitigated（主张者单方不得关闭）
            for (const br of blockerRisks) {
                if (stillUnresolved.has(br.source_risk_id))
                    continue;
                if (br.handling && critRaw?.verdict === 'pass') {
                    br.status = 'mitigated';
                }
            }
            return true;
        };
        // 确认循环：新阻断风险 → 有界修订 → 新版本 → 完整重确认（两版票不混用）
        // eslint-disable-next-line no-constant-condition
        while (true) {
            const out = await runConfirmation();
            if (!out) {
                phases.push({ phase: 'phase6', status: 'failed', detail: 'confirmation crashed' });
                return blocked('provider_failure', 'Confirmation round crashed.');
            }
            finalA = out.tally.A;
            respondents = out.tally.respondents;
            accepts = out.tally.accepts;
            const needResp = Math.max(c2.quorum_min, Math.ceil(E.length / 2));
            if (respondents < needResp) {
                phases.push({ phase: 'phase6', status: 'failed', detail: `quorum ${respondents}/${needResp}` });
                return blocked('quorum_not_met', `Confirmation quorum not met: ${respondents}/${needResp}.`, 'quorum_failed');
            }
            if (out.newBlockers.length > 0) {
                if (revotesUsed >= c2.confirm_revote_max) {
                    phases.push({ phase: 'phase6', status: 'failed', detail: 'revote budget exhausted with new blockers' });
                    return blocked('validation_failed', '新阻断风险出现但重确认预算已用尽，新包不可执行。', 'round_cap');
                }
                revotesUsed++;
                emit(`phase 6: ${out.newBlockers.length} new blocker(s), bounded revision ${revotesUsed}/${c2.confirm_revote_max}`);
                const ok = await reviseForBlockers(out.newBlockers);
                if (!ok) {
                    phases.push({ phase: 'phase6', status: 'failed', detail: 'revision failed' });
                    return blocked('provider_failure', 'Bounded revision failed.', 'quorum_failed');
                }
                materialVersion++;
                material_hash = materialHash(materialVersion, packagePayload());
                events.push(`package:v${materialVersion}:${material_hash}:revise`);
                continue; // 对新版本完整重确认
            }
            break;
        }
        phases.push({ phase: 'phase6', status: 'ok', detail: `round ${confirmRound}: A=${finalA}/${W_E}` });
        // 分级：分母=冻结 E；独立支持=至少一个 ∉ {原作者, decider} 的投票者在同一版本 accept；A=0 永不授予
        const independentSupport = accepts.some((v) => v !== selectedAuthor && v !== deciderId);
        let level = computeConsensusLevel({
            acceptWeight: finalA, frozenWeight: W_E,
            independentSupport, deciderAuthorized: false,
        });
        // 低于阈值 → decider 授权调用（≤1 次）；refuse/undecidable → deadlock；调用失败 → blocked
        let authorized = null;
        if (level === null) {
            const text = await callModel(ctx, 'authorize', deciderProvider, AUTHORIZE_PROMPT(topic, material_hash, `A=${finalA}, W_E=${W_E}, respondents=${respondents}`, dissentItems.map((d) => `- ${d.direction_id}: ${d.rejected_because}`).join('\n') || '(无)'), 'phase6:authorize');
            const raw = parseJsonBlock(text, ctx, 'phase6:authorize');
            const v = raw?.verdict;
            authorized = v === 'authorize' || v === 'refuse' || v === 'undecidable' ? v : null;
            if (authorized === 'authorize') {
                events.push('authorize:granted');
                level = computeConsensusLevel({
                    acceptWeight: finalA, frozenWeight: W_E,
                    independentSupport, deciderAuthorized: true,
                });
                if (level === null) {
                    // 授权也救不回来（独立支持缺失或 A=0）→ blocked
                    phases.push({ phase: 'phase6', status: 'failed', detail: 'authorized but level still null' });
                    return blocked('validation_failed', 'Decider authorized but consensus level still not grantable (independent support or A=0).');
                }
            }
            else if (authorized === 'refuse' || authorized === 'undecidable') {
                phases.push({ phase: 'phase6', status: 'failed', detail: `authorize ${authorized}` });
                events.push(`authorize:${authorized}`);
                return finish('deadlock', {
                    block_reason: 'undecidable',
                    stop_reason: 'undecidable',
                    conclusion: `Decider ${authorized === 'refuse' ? '拒绝' : '无法裁决'}授权：${String(raw?.reason ?? '')}`.slice(0, 500),
                    participants: E,
                });
            }
            else {
                phases.push({ phase: 'phase6', status: 'failed', detail: 'authorize call failed' });
                return blocked('provider_failure', 'Decider authorization call failed.');
            }
        }
        // ---- 终态校验（§6 host 校验清单） ----
        const finalErrors = [];
        // 1. 所选 direction 存在
        if (!dirById.has(selectedDirectionId))
            finalErrors.push('selected direction missing');
        // 2. 行动属于已确认版本（哈希一致）：finalPkg 即哈希输入，构造一致
        const checkHash = materialHash(materialVersion, packagePayload());
        if (checkHash !== material_hash)
            finalErrors.push('material hash mismatch');
        // 3. 行动 ID 全局唯一
        const actionIds = finalPkg.actions.map((a) => a.id);
        if (new Set(actionIds).size !== actionIds.length)
            finalErrors.push('duplicate action ids');
        // 4. 风险台账无未处理阻断项
        const openBlockers = risks.filter((r) => r.status === 'open' && r.severity === 'blocker');
        if (openBlockers.length > 0) {
            finalErrors.push(`open blockers: ${openBlockers.map((r) => r.source_risk_id).join(',')}`);
        }
        // 5. dissent 覆盖 required_dissent_ids
        {
            const need = new Set(requiredIds());
            const got = new Set(dissentItems.map((d) => d.direction_id));
            const missing = [...need].filter((id) => !got.has(id));
            if (missing.length > 0)
                finalErrors.push(`dissent missing: ${missing.join(',')}`);
        }
        // 6. 确认统计与审计一致（A/respondents 与 accepts 列表自洽）
        if (finalA !== accepts.length)
            finalErrors.push('accept count mismatch');
        if (level === null)
            finalErrors.push('no consensus level');
        if (finalErrors.length > 0) {
            phases.push({ phase: 'phase6', status: 'failed', detail: `final validation: ${finalErrors.join('; ')}` });
            return blocked('validation_failed', `Final validation failed: ${finalErrors.join('; ')}.`);
        }
        phases.push({ phase: 'final_validation', status: 'ok', detail: `level=${level}` });
        // ---- 结果组装 ----
        const actionItems = finalPkg.actions.map((a) => ({
            id: a.id,
            text: a.text,
            owner: a.owner,
            risk_refs: a.risk_refs,
        }));
        return finish('completed', {
            consensus_level: level,
            selected_direction_id: selectedDirectionId,
            decision_rationale: decisionRationale,
            action_items: actionItems,
            risks,
            dissent: dissentItems,
            confidence: finalPkg.confidence,
            conclusion: finalPkg.conclusion,
            stop_reason: 'confirmed',
            material_hash,
            material_version: materialVersion,
            confirmation: { round: confirmRound, A: finalA, W_E, window_ms: c2.confirm_window_ms, late_votes: 0, respondents },
            quorum: { phase: 'phase6', respondents, required: Math.max(c2.quorum_min, Math.ceil(E.length / 2)) },
            authorized,
            participants: E,
        });
    }
    catch (err) {
        if (err instanceof BudgetExceeded) {
            events.push(`blocked:budget_exhausted:${err.message}`);
            return finish('blocked', {
                block_reason: 'budget_exhausted',
                stop_reason: 'budget_exhausted',
                conclusion: `Budget exhausted: ${err.message}`,
            });
        }
        events.push(`error:${err.message?.slice(0, 200)}`);
        return finish('blocked', {
            block_reason: 'provider_failure',
            stop_reason: 'quorum_failed',
            conclusion: `Unexpected error: ${err.message?.slice(0, 300)}`,
        });
    }
}
// ============ v2 → v1 结果适配（MCP deliberation_status 固定结构复用） ============
/**
 * 把 v2 结果塞进 v1 DeliberationResult 形状，供 MCP `deliberation_status` 复用
 *（`jobToResult` 直接读取该形状的字段）。
 * - completed → completed；blocked → blocked；deadlock → partial
 * - stages：v2 phase 名经 detail 保留，stage 字段做类型适配
 * - v2 无 verifier → verification.status='skipped'（诚实标记，不伪造）
 */
export function consensusToDeliberationResult(r, topic, deciderId = '') {
    const status = r.status === 'completed' ? 'completed' : r.status === 'deadlock' ? 'partial' : 'blocked';
    const toV1Owner = (o) => (o === 'user' ? 'user' : 'executor');
    const actionItems = r.action_items.map((a) => ({
        id: a.id,
        title: a.text.slice(0, 120) || a.id,
        detail: a.text,
        owner: toV1Owner(a.owner),
        verification: a.risk_refs.length > 0 ? `risk_refs: ${a.risk_refs.join(', ')}` : '',
    }));
    const dissentViews = r.dissent.map((d) => `${d.direction_id}: ${d.rejected_because}`);
    const conclusion = r.status === 'completed'
        ? r.conclusion
        : `${r.block_reason ?? r.status}: ${r.conclusion ?? ''}`.slice(0, 500);
    const stages = r.phases.map((p) => ({
        stage: p.phase,
        status: p.status === 'ok' ? 'ok' : p.status === 'partial' ? 'partial' : p.status === 'failed' ? 'failed' : 'skipped',
        detail: p.detail,
    }));
    return {
        topic,
        status,
        stages,
        participants: r.participants,
        degraded: r.degraded,
        rounds: [],
        summaryMarkdown: r.status === 'completed'
            ? `共识等级 ${r.consensus_level}（material ${r.material_hash}）。\n\n${r.conclusion}`
            : `未完成：${conclusion}`,
        summaryStatus: r.status === 'completed' ? 'ok' : 'skipped',
        verification: {
            status: 'skipped',
            verifier: '',
            issues: [],
            verifiedConclusion: '',
            rawText: '',
        },
        decision: {
            decider: deciderId,
            decidedBy: deciderId || 'host',
            conclusion,
            confidence: r.confidence,
            dissent: dissentViews,
            approvedActions: actionItems,
            rawText: r.decision_rationale ?? '',
        },
        actionItems,
        parseErrors: r.parseErrors,
        callsMade: r.callsMade,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
    };
}
