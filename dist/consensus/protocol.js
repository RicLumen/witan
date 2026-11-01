import { effectiveQuota } from '../config/pool-state.js';
import { createProvider, getEffortDiagnostic, resolveParticipants } from '../providers/factory.js';
import { withConsensusProviders } from './provider-lifecycle.js';
import { extractJsonBlock, parseInformationGaps } from '../deliberation/output.js';
import { QuotaScheduler } from '../deliberation/scheduler.js';
import { verifyCallDocs } from '../admission/manifest.js';
import { abortError, currentSignal, withAbortSignal } from '../utils/cancellation.js';
import { resolveCallTimeoutMs } from '../providers/deadline.js';
import { blockedResult, completedResult, deadlockResult, defaultBudgetCapTokens, defaultKSelect, resolveConsensusV2Config, validateConsensusV2Config, } from './types.js';
import { aggregateBallots, aggregateConfirmationGaps, canonicalize, checkQuorum, computeConsensusLevel, cosineSim, majorityProtected, materialHash, rankCandidates, requiredDissentIds, riskKey, selectRepresentative, sha256Hex, structuralEquivalent, validateBallot, } from './host.js';
import { ADVOCATE_PROMPT, AUTHORIZE_PROMPT, CONFIRM_PROMPT, CRITIC_PROMPT, DECIDER_SELECT_PROMPT, FIX_PROMPT, GRAY_ZONE_PROMPT, PHASE1_PROMPT, PHASE2_PROMPT, RISK_DISPOSITION_PROMPT, TIEBREAK_PROMPT, } from './prompts.js';
import { NullEmbeddingProvider } from './embedding.js';
import { AuditLedger } from './audit.js';
import { BudgetExceeded, CallBudget, TokenBudget, estimateTokens, meteredCall, } from './metering.js';
import { checkResumedConnectionBinding, projectFrozenParticipant, ResumeRefusedError, validateCheckpoint, validateV2CheckpointState, V2_PHASE_ORDER, } from '../deliberation/checkpoint.js';
import { isAdmissibleProvider } from '../admission/evidence.js';
import { SecurityFailure } from '../admission/security.js';
function parseJsonBlock(text, ctx, what) {
    if (text === null)
        return null;
    const block = extractJsonBlock(text);
    if (!block.ok) {
        ctx.parseErrors.push(block.reason === 'missing'
            ? `${what}: no \`\`\`json block found`
            : `${what}: invalid JSON`);
        return null;
    }
    return block.value;
}
/**
 * 严格 CriticOutput 运行时校验（R-10）：
 * verdict 必填且为 pass|needs_fix；blocking_unresolved 若出现须为 string[]；
 * new_risks 若出现须为合法数组。
 * 未知或越界的 risk ID → 整个审查无效（进有界候补）。
 * 台账里存在但不是 blocker 的 ID → 丢掉该 ID 并记审计，审查其余部分仍有效。
 */
function validateCriticOutput(raw, reviewedRisks, what, ctx) {
    if (!raw || typeof raw !== 'object') {
        ctx.parseErrors.push(`${what}: critic output missing or not an object`);
        return null;
    }
    const r = raw;
    if (r.verdict !== 'pass' && r.verdict !== 'needs_fix') {
        ctx.parseErrors.push(`${what}: critic verdict must be "pass"|"needs_fix", got ${JSON.stringify(r.verdict)?.slice(0, 40)}`);
        return null;
    }
    let blocking;
    const droppedNonBlockers = [];
    if (r.blocking_unresolved !== undefined) {
        if (!Array.isArray(r.blocking_unresolved) || !r.blocking_unresolved.every((x) => typeof x === 'string')) {
            ctx.parseErrors.push(`${what}: critic blocking_unresolved must be string[]`);
            return null;
        }
        const scope = new Map(reviewedRisks.map((risk) => [risk.source_risk_id, risk.severity]));
        const kept = [];
        for (const id of r.blocking_unresolved) {
            const severity = scope.get(id);
            if (severity === undefined) {
                ctx.parseErrors.push(`${what}: blocking_unresolved references unknown or out-of-scope risk "${id.slice(0, 60)}"`);
                return null;
            }
            if (severity !== 'blocker') {
                droppedNonBlockers.push({ risk_id: id, severity });
                continue;
            }
            kept.push(id);
        }
        blocking = kept;
    }
    const newRisks = validateNewRisks(r.new_risks, `${what}: critic`, ctx);
    if (!newRisks.valid)
        return null;
    if (droppedNonBlockers.length > 0) {
        ctx.audit.record('blocking_unresolved_non_blocker_dropped', { what, dropped: droppedNonBlockers });
    }
    return { verdict: r.verdict, blocking_unresolved: blocking, new_risks: newRisks.items };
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
/** R-13：每审查入口最多尝试次数（1 首选 + 1 候补），有界。 */
const MAX_CRITIC_ATTEMPTS = 2;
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
function formatActionItem(a, withOwner = true) {
    const owner = withOwner ? ` (owner: ${a.owner})` : '';
    const verify = a.verification ? ` (verify: ${a.verification})` : '';
    return `${a.id}: ${a.text}${owner}${verify}`;
}
/**
 * 严格行动 schema（R-18）：草案 / 裁决包 / 修订包共用。
 * 非空列表、合法唯一 ID、非空 text/owner、risk_refs 必须引用已知风险。
 * 不合法返回 null（调用方按阶段语义处理：方向阻塞或整场 blocked）。
 */
function validateActionItems(raw, knownRiskIds, what, ctx) {
    if (!Array.isArray(raw) || raw.length === 0) {
        ctx.parseErrors.push(`${what}: action_items must be a non-empty array (§3 completed 要求非空)`);
        return null;
    }
    if (raw.length > 30) {
        ctx.parseErrors.push(`${what}: action_items cap 30, got ${raw.length}`);
        return null;
    }
    const seen = new Set();
    const out = [];
    for (let i = 0; i < raw.length; i++) {
        const a = raw[i];
        const id = typeof a?.id === 'string' && a.id.trim() ? a.id.trim() : '';
        const text = typeof a?.text === 'string' && a.text.trim() ? a.text : '';
        const owner = typeof a?.owner === 'string' && a.owner.trim() ? a.owner : '';
        if (!id || !text || !owner) {
            ctx.parseErrors.push(`${what}: action[${i}] must have non-empty id/text/owner`);
            return null;
        }
        if (seen.has(id)) {
            ctx.parseErrors.push(`${what}: duplicate action id "${id}"`);
            return null;
        }
        seen.add(id);
        let verification;
        if (a.verification !== undefined) {
            if (typeof a.verification !== 'string' || !a.verification.trim()) {
                ctx.parseErrors.push(`${what}: action "${id}" verification must be a non-empty string when present`);
                return null;
            }
            verification = a.verification.trim();
        }
        const refs = Array.isArray(a.risk_refs) ? a.risk_refs : [];
        for (const r of refs) {
            if (typeof r !== 'string' || !knownRiskIds.has(r)) {
                ctx.parseErrors.push(`${what}: action "${id}" references unknown risk "${String(r).slice(0, 60)}"`);
                return null;
            }
        }
        out.push({ id, text, owner, risk_refs: refs, ...(verification ? { verification } : {}) });
    }
    return out;
}
/** 统一风险处理意见应用（R-08）：草案与修正同一 schema。 */
function applyRiskHandling(list, risks, actions, actorId, what, ctx) {
    if (list === undefined)
        return;
    if (!Array.isArray(list)) {
        ctx.parseErrors.push(`${what}: risk_handling must be an array`);
        return;
    }
    const actionIds = new Set(actions.map((a) => a.id));
    for (const e of list) {
        const rh = e;
        const rid = typeof rh?.risk_id === 'string' ? rh.risk_id : '';
        const handling = typeof rh?.handling === 'string' ? rh.handling : '';
        if (!rid || !handling.trim()) {
            ctx.parseErrors.push(`${what}: risk_handling item must have risk_id and non-empty handling`);
            continue;
        }
        const rec = risks.find((r) => r.source_risk_id === rid);
        if (!rec) {
            ctx.parseErrors.push(`${what}: risk_handling references unknown risk "${rid.slice(0, 60)}"`);
            continue;
        }
        if (rec.status !== 'open')
            continue; // 已关闭的不再改写
        const linked = rh.linked_actions === undefined ? [] : rh.linked_actions;
        // 提供了字段就必须整体合法，不能把数字/对象/非法引用过滤成空证据。
        if (!Array.isArray(linked) || !linked.every((a) => typeof a === 'string' && actionIds.has(a))) {
            ctx.parseErrors.push(`${what}: risk_handling "${rid}" linked_actions contains invalid or unknown action ${JSON.stringify(rh.linked_actions)} — handling REJECTED`);
            continue;
        }
        rec.handling = handling;
        rec.linked_actions = linked;
        rec.handling_draft_hash = actionDraftHash(actions);
        delete rec.review_draft_hash;
        rec.actor = actorId;
        ctx.audit.record('risk_handling', { risk_id: rid, actor: actorId, linked_actions: linked, draft_hash: rec.handling_draft_hash, what });
    }
}
const actionDraftHash = (actions) => sha256Hex(canonicalize(actions));
/** 替换草案时，失效证据不能再关闭风险；未变的关联行动可保留处理，但必须重新独立复核。 */
function replaceRiskDraft(list, previous, current, what, ctx) {
    const oldHash = actionDraftHash(previous);
    const nextHash = actionDraftHash(current);
    if (oldHash === nextHash)
        return;
    for (const rec of list) {
        if (rec.handling_draft_hash !== oldHash && rec.decision_draft_hash !== oldHash)
            continue;
        const linked = rec.linked_actions ?? [];
        const evidenceUnchanged = rec.handling_draft_hash === oldHash && linked.length > 0 && linked.every((id) => {
            const before = previous.find((a) => a.id === id);
            const after = current.find((a) => a.id === id);
            return !!before && !!after && canonicalize(before) === canonicalize(after);
        });
        if (rec.status !== 'open') {
            transitionRisk(rec, 'open', { actor: 'host', reason: `${what}: draft changed; prior review/decision invalidated` }, ctx);
        }
        delete rec.review_draft_hash;
        delete rec.decided_by;
        delete rec.decision_draft_hash;
        delete rec.decision_reason;
        if (evidenceUnchanged) {
            rec.handling_draft_hash = nextHash;
        }
        else {
            delete rec.handling;
            delete rec.linked_actions;
            delete rec.handling_draft_hash;
        }
        ctx.audit.record('risk_evidence_invalidated', {
            risk_id: rec.source_risk_id, old_draft_hash: oldHash, draft_hash: nextHash,
            handling_retained: evidenceUnchanged, what,
        });
    }
}
function hasCurrentRiskHandling(rec, actions) {
    const draftHash = actionDraftHash(actions);
    const ids = new Set(actions.map((a) => a.id));
    return !!rec.handling?.trim() && rec.handling_draft_hash === draftHash &&
        (rec.linked_actions ?? []).every((id) => ids.has(id));
}
/** 所有 mitigated 转换共用当前版本与行动引用校验。 */
function mitigateReviewedRisk(rec, actions, reviewer, what, ctx) {
    if (!hasCurrentRiskHandling(rec, actions))
        return false;
    rec.review_draft_hash = actionDraftHash(actions);
    transitionRisk(rec, 'mitigated', { actor: reviewer, decided_by: reviewer, reason: `${what}: independent review pass (draft ${rec.review_draft_hash})` }, ctx);
    return true;
}
function recordRiskReview(what, reviewer, actions, scope, ctx) {
    ctx.audit.record('risk_review', {
        what, reviewer, draft_hash: actionDraftHash(actions), risk_ids: scope.map((r) => r.source_risk_id),
    });
}
/** 只应用当前材料范围内有理由、权限合法的书面处置。 */
function applyRiskDecisions(raw, scope, actions, actor, mayAccept, mayReject, what, ctx) {
    if (raw === undefined)
        return;
    if (!Array.isArray(raw)) {
        ctx.parseErrors.push(`${what}: risk_decisions must be an array`);
        return;
    }
    for (const item of raw) {
        const rec = scope.find((r) => r.source_risk_id === item?.risk_id);
        const reason = typeof item?.reason === 'string' ? item.reason.trim() : '';
        if (!rec || rec.status !== 'open' || !reason) {
            ctx.parseErrors.push(`${what}: risk_decisions requires an open in-scope risk and written reason`);
            continue;
        }
        const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : '';
        if ((item.decision === 'accepted' && mayAccept) ||
            (item.decision === 'rejected' && mayReject.has(rec.source_risk_id) && evidence)) {
            rec.decision_draft_hash = actionDraftHash(actions);
            rec.decision_reason = reason + (evidence ? `；不适用证据：${evidence}` : '');
            transitionRisk(rec, item.decision, { actor, decided_by: actor, reason: rec.decision_reason }, ctx);
        }
        else {
            ctx.parseErrors.push(`${what}: risk_decisions "${rec.source_risk_id}" lacks authority or explicit inapplicability evidence; kept open`);
        }
    }
}
/** Shape validation only: diagnostics are the sole side effect; no ledger or audit writes. */
function validateNewRisks(list, what, ctx) {
    const items = [];
    if (list === undefined)
        return { valid: true, items };
    if (!Array.isArray(list)) {
        ctx.parseErrors.push(`${what}: new_risks must be an array`);
        return { valid: false, items };
    }
    let valid = true;
    for (const entry of list) {
        const e = entry;
        if (!e || typeof e.text !== 'string' || !e.text.trim() || e.text.length > 2000) {
            ctx.parseErrors.push(`${what}: new_risks[].text invalid`);
            valid = false;
            continue;
        }
        if (!['blocker', 'major', 'minor'].includes(e.severity)) {
            ctx.parseErrors.push(`${what}: new_risks[].severity invalid`);
            valid = false;
            continue;
        }
        items.push({ text: e.text, severity: e.severity });
    }
    return { valid, items };
}
/** 新增风险单调登记（R-08/R-09/§2 P1）：只增不改，host 分配 ID。 */
function registerNewRisks(list, risks, origin, actorId, what, ctx) {
    const ids = [];
    const { items } = validateNewRisks(list, what, ctx);
    for (const e of items) {
        const sid = `r-${origin}-n${risks.length + 1}`;
        risks.push({
            source_risk_id: sid,
            risk_key: riskKey(e.text),
            text: e.text,
            severity: e.severity,
            status: 'open',
            origin,
            actor: actorId,
        });
        ids.push(sid);
        ctx.audit.record('risk_registered', { risk_id: sid, severity: e.severity, origin, actor: actorId, what });
    }
    return ids;
}
/** 风险状态转换（带审计；R-11 权限语义由调用方保证）。 */
function transitionRisk(rec, to, opts, ctx) {
    const from = rec.status;
    rec.status = to;
    if (opts.reason)
        rec.handling = rec.handling ?? opts.reason;
    rec.actor = opts.actor;
    if (opts.decided_by)
        rec.decided_by = opts.decided_by;
    ctx.audit.record('risk_transition', {
        risk_id: rec.source_risk_id, from, to,
        actor: opts.actor, decided_by: opts.decided_by ?? null, reason: (opts.reason ?? '').slice(0, 300),
        draft_hash: rec.review_draft_hash ?? rec.decision_draft_hash ?? null,
    });
}
/**
 * 批评者选择（R-22）：区分"是否评价过"与分数，不用 -1 哨兵。
 * 1. 首选：有真实不同偏好（top-1 投了其他方向）且给本方向打过分的非作者，按真实最低分排序；
 * 2. 无 → 任一可用非作者，标记 independent_reviewer（明确不是实际反对者）；
 * 3. 仍无 → null（调用方按 require_peer_review 决定阻塞或降级）。
 * 排除：主张者（含候补）、代表原作者、全部 co_authors（R-12 用完整作者集合）。
 */
export function selectCritic(d, E, available, validBallots, dirOf, excludeExtra = new Set()) {
    const excluded = new Set([...d.authorSet, ...excludeExtra]);
    const eligible = E.filter((id) => available.has(id) && !excluded.has(id));
    const info = eligible.map((id) => {
        const b = validBallots.find((x) => x.voter === id);
        const votedOther = !!b && b.rankedIds.length > 0 && dirOf(b.rankedIds[0]) !== d.direction_id;
        const scores = d.members
            .map((m) => b?.scoresById[m])
            .filter((s) => typeof s === 'number');
        // R-22：方向 score 取成员 max（§5 Phase 2，与 aggregateBallots 一致），再按方向真实评分升序选批评者
        const dirScore = scores.length > 0 ? Math.max(...scores) : null;
        return { id, votedOther, hasScore: scores.length > 0, dirScore };
    });
    // 首选池：真实不同偏好 + 有合法评分，按方向真实评分升序（最反对者优先）
    const preferred = info
        .filter((x) => x.votedOther && x.hasScore)
        .sort((a, b) => (a.dirScore - b.dirScore) || (a.id < b.id ? -1 : 1));
    if (preferred.length > 0)
        return { criticId: preferred[0].id, independent: false };
    // 降级：任一可用非作者（有评分离散优先），标记 independent_reviewer
    const fallback = [...info].sort((a, b) => Number(b.hasScore) - Number(a.hasScore) || (a.id < b.id ? -1 : 1));
    if (fallback.length > 0)
        return { criticId: fallback[0].id, independent: true };
    return { criticId: null, independent: false };
}
/**
 * 异议证据引用表（R-05）：引用绑定稳定来源、方向、字段。
 * - ballot_reason：去标识投票者（V1..Vn）的投票理由；
 * - proposal_field：无投票理由时的回退（goal/key_actions，注明回退）；
 * - risk：该方向的风险条目。
 */
function buildEvidenceTable(dirs, validBallots, proposalById, risks, dirOf, excludeVoter) {
    const table = new Map();
    const byDirection = new Map();
    const anonOf = new Map();
    validBallots.forEach((b, i) => anonOf.set(b.voter, `V${i + 1}`));
    const push = (e) => {
        table.set(e.ref, e);
        const arr = byDirection.get(e.direction_id) ?? [];
        arr.push(e);
        byDirection.set(e.direction_id, arr);
    };
    for (const d of dirs) {
        let n = 0;
        // 投票理由（归属该方向的成员 proposal）
        for (const b of validBallots) {
            for (const [pid, reason] of Object.entries(b.reasonsById)) {
                if (dirOf(pid) !== d.direction_id)
                    continue;
                n++;
                push({
                    ref: `ev:${d.direction_id}:reason:${n}`,
                    kind: 'ballot_reason',
                    direction_id: d.direction_id,
                    voter_anon: anonOf.get(b.voter) ?? b.voter,
                    text: reason,
                });
                // 内部审计保留真实投票者（R-05：引用归属可查）
                table.get(`ev:${d.direction_id}:reason:${n}`).voter = b.voter;
            }
        }
        void excludeVoter;
        // 回退：proposal 结构字段（注明回退）
        const rep = proposalById.get(d.representative);
        if (rep) {
            n++;
            push({
                ref: `ev:${d.direction_id}:field:goal`,
                kind: 'proposal_field',
                direction_id: d.direction_id,
                field: 'goal',
                text: `（回退引用）目标：${rep.data.goal}`,
            });
            n++;
            push({
                ref: `ev:${d.direction_id}:field:key_actions`,
                kind: 'proposal_field',
                direction_id: d.direction_id,
                field: 'key_actions',
                text: `（回退引用）关键动作：${rep.data.key_actions.join('；')}`,
            });
        }
        // 风险条目
        for (const r of risks) {
            if (!(d.members.includes(r.origin) || r.origin === d.direction_id))
                continue;
            n++;
            push({
                ref: `ev:${d.direction_id}:risk:${r.source_risk_id}`,
                kind: 'risk',
                direction_id: d.direction_id,
                field: r.source_risk_id,
                text: `[${r.severity}/${r.status}] ${r.text}`,
            });
        }
    }
    return { table, byDirection };
}
/**
 * dissent 引用校验（R-05）：
 * 1. 引用存在（解析到证据表）；
 * 2. 归属被回应的方向；
 * 3. 来自其他模型（非 decider 本人，§4.3 No self-approval）。
 * 返回合法条目；非法记入 parseErrors 并丢弃。
 */
function validateDissentRefs(items, table, deciderId, what, ctx) {
    const out = [];
    for (const x of items) {
        const did = typeof x?.direction_id === 'string' ? x.direction_id : '';
        const ref = typeof x?.strongest_argument_ref === 'string' ? x.strongest_argument_ref : '';
        const because = typeof x?.rejected_because === 'string' ? x.rejected_because : '';
        if (!did || !ref || !because.trim()) {
            ctx.parseErrors.push(`${what}: dissent item malformed (direction_id/strongest_argument_ref/rejected_because 必填)`);
            continue;
        }
        const ev = table.get(ref);
        if (!ev) {
            ctx.parseErrors.push(`${what}: dissent ref "${ref.slice(0, 80)}" 不存在于证据表`);
            continue;
        }
        if (ev.direction_id !== did) {
            ctx.parseErrors.push(`${what}: dissent ref "${ref.slice(0, 80)}" 归属方向 ${ev.direction_id}，不是被回应的 ${did}`);
            continue;
        }
        const voter = ev.voter;
        if (ev.kind === 'ballot_reason' && voter === deciderId) {
            ctx.parseErrors.push(`${what}: dissent ref "${ref.slice(0, 80)}" 来自 decider 本人，违反 No self-approval`);
            continue;
        }
        out.push({ direction_id: did, strongest_argument_ref: ref, rejected_because: because });
    }
    return out;
}
/** 准入预算的输入估算：按实际 prompt 模板测量（R-01/§7.2"按实际 prompt 计算"）。 */
function estimateAdmissionInputs(topic, N0, kTop, revoteMax, batchGray, maxPairs, refineRounds) {
    const t = estimateTokens;
    const sampleProposal = 'x'.repeat(3000); // 代表性正文长度
    const sampleSummary = 'y'.repeat(400);
    const sampleMaterials = Array.from({ length: N0 }, (_, i) => ({
        label: LABELS[i] ?? '?',
        summary: sampleSummary,
        keyRisks: '风险描述 (major)',
        appliesWhen: '适用条件',
        notAppliesWhen: '不适用条件',
    }));
    const Mworst = N0; // 最坏：平票失败保留全部（R-13）
    const grayPairs = [];
    const nGrayPairs = Math.min(Math.max(1, (Mworst * (Mworst - 1)) / 2), maxPairs);
    for (let i = 0; i < Math.min(nGrayPairs, 3); i++) {
        grayPairs.push({
            pairId: `pair-${i + 1}`,
            a: { directionId: 'd-01', goal: 'g', constraints: ['c'], keyActions: ['a'], numericConditions: ['n'], blockers: [], text: sampleProposal },
            b: { directionId: 'd-02', goal: 'g', constraints: ['c'], keyActions: ['a'], numericConditions: ['n'], blockers: [], text: sampleProposal },
        });
    }
    const dirs = Array.from({ length: Mworst }, (_, i) => ({
        id: `d-0${i + 1}`, direction: '方向', actions: '- a-01: 行动', top1: 1, score: 8,
    }));
    const specs = [
        { cls: 'phase1', logicalMax: N0, inputEst: t(PHASE1_PROMPT(topic)) },
        { cls: 'phase2', logicalMax: N0, inputEst: t(PHASE2_PROMPT(topic, sampleMaterials, 'A', kTop)) },
        { cls: 'tiebreak', logicalMax: 1, inputEst: t(TIEBREAK_PROMPT(topic, ['p-01', 'p-02'])) },
        {
            // R-17：灰区只有初始 1 批；补位不触发新批次
            cls: 'gray',
            logicalMax: 1,
            inputEst: t(GRAY_ZONE_PROMPT(batchGray ? grayPairs : grayPairs.slice(0, 1))),
        },
        { cls: 'advocate', logicalMax: refineRounds * Mworst, inputEst: t(ADVOCATE_PROMPT(topic, '方向', sampleProposal, '- r-1 [blocker/open]: 风险')) },
        { cls: 'critic', logicalMax: refineRounds * Mworst, inputEst: t(CRITIC_PROMPT(topic, '方向', '- a-01: 行动', '- r-1 [blocker/open]: 风险', false, ['r-1'])) },
        { cls: 'fix4', logicalMax: refineRounds * Mworst, inputEst: t(FIX_PROMPT(topic, '方向', '未解决阻断风险: r-1')) },
        { cls: 'fixReview4', logicalMax: refineRounds * Mworst, inputEst: t(CRITIC_PROMPT(topic, '方向', '- a-01: 行动', '- r-1 [blocker/open]: 风险', false, ['r-1'])) },
        // R-13：候补逻辑上限与 CallBudget 一致（每审查入口最多 1 次候补）
        { cls: 'substitute', logicalMax: (2 - 1) * 2 * refineRounds * Mworst, inputEst: t(CRITIC_PROMPT(topic, '方向', '- a-01: 行动', '- r-1 [blocker/open]: 风险', false, ['r-1'])) },
        { cls: 'select', logicalMax: 1, inputEst: t(DECIDER_SELECT_PROMPT(topic, dirs, '证据', [{ id: 'd-01', top1: 1 }])) },
        { cls: 'riskDisposition', logicalMax: refineRounds * Mworst + 1, inputEst: t(RISK_DISPOSITION_PROMPT(topic, '方向、来源条件与行动草案：- a-01: 行动', '- r-1 [blocker/open]: 风险', true)) },
        { cls: 'authorize', logicalMax: 1, inputEst: t(AUTHORIZE_PROMPT(topic, 'sha256:x', 'A=1, W_E=3', '异议')) },
        { cls: 'confirm', logicalMax: N0 * (1 + revoteMax), inputEst: t(CONFIRM_PROMPT(topic, '行动包', 'sha256:x', '风险')) },
        { cls: 'revise6', logicalMax: Math.max(revoteMax, 1), inputEst: t(FIX_PROMPT(topic, 'd-01', '阻断风险')) },
        { cls: 'revise6Review', logicalMax: Math.max(revoteMax, 1), inputEst: t(CRITIC_PROMPT(topic, 'd-01', '行动', '风险', false, [])) },
    ];
    return specs;
}
export async function deliberateV2(topic, config, opts = {}) {
    // Run-level cancel scope (round-2 item 4): same contract as v1 — a
    // security failure aborts the whole run (see the top-level catch),
    // cancelling in-flight sibling calls instead of letting them complete
    // after the run died. The outer signal (the job's, via ALS) is
    // forwarded into the controller so shutdown pauses still propagate.
    // NOTE: the body below keeps its original indentation (one level less
    // than the new nesting) to keep this diff minimal.
    const outer = currentSignal();
    const runController = new AbortController();
    if (outer)
        outer.addEventListener('abort', () => runController.abort(outer.reason), { once: true });
    return withAbortSignal(runController.signal, () => withConsensusProviders(async () => {
        const emit = opts.onEvent ?? (() => { });
        // ---- 0. Resume validation (item 4 slice 2) ----
        // The checkpoint is the run's identity on resume: topic, frozen
        // roster and frozen protocol parameters come from it, never from the
        // caller's fresh arguments (mirrors the v1 resume contract).
        const resume = opts.resumeFrom ? validateCheckpoint(opts.resumeFrom) : undefined;
        if (resume && resume.protocol !== 'v2') {
            throw new Error(`checkpoint: resume supports protocol v2 only (got ${resume.protocol})`);
        }
        if (resume && opts.checkpointJobId !== undefined && opts.checkpointJobId !== resume.job_id) {
            throw new Error('checkpoint: checkpointJobId does not match resumeFrom.job_id');
        }
        if (resume && topic !== resume.topic) {
            throw new Error('checkpoint: topic does not match resumeFrom.topic');
        }
        if (resume?.security_failed) {
            throw new Error('checkpoint: run carries a security-failure terminal marker; refusing resume (permanently unresumable)');
        }
        const restored = resume ? validateV2CheckpointState(resume.state, resume.phase) : undefined;
        const resumePhaseIdx = restored ? V2_PHASE_ORDER.indexOf(resume.phase) : -1;
        /** True when the named phase already completed: skip it, never re-run it. */
        const completed = (phase) => resumePhaseIdx >= V2_PHASE_ORDER.indexOf(phase);
        const startedAt = restored?.startedAt ?? new Date().toISOString();
        const runId = restored?.runId ?? opts.runId ?? `v2-${Date.now().toString(36)}`;
        // Fresh runs validate + resolve the caller's config; resumed runs use
        // the frozen parameters — a post-crash config edit must not change
        // protocol behavior mid-deliberation.
        let c2;
        if (restored) {
            c2 = restored.consensus_v2;
        }
        else {
            validateConsensusV2Config(config.consensus_v2);
            c2 = resolveConsensusV2Config(config.consensus_v2);
        }
        const parseErrors = restored ? [...restored.parseErrors] : [];
        const phases = restored ? restored.phases.map((p) => ({ ...p })) : [];
        const degraded = restored ? restored.degraded.map((d) => ({ ...d })) : [];
        const risks = restored ? structuredClone(restored.risks) : [];
        /** 确认中新发现：独立台账，不改写计票中的载荷（R-15）。 */
        const pendingRisks = restored ? structuredClone(restored.pendingRisks) : [];
        /**
         * 最终确认轮汇总的信息缺口（每轮确认后刷新；Phase 6 之前终态取 []/false）。
         * 声明于顶层（baseFields 之前），避免早期 blocked 路径触及时序死区。
         */
        let finalGaps = restored ? structuredClone(restored.finalGaps) : [];
        let finalGapsBlock = restored ? restored.finalGapsBlock : false;
        const usage = restored ? structuredClone(restored.usage) : [];
        // Seeded from the prefix digest: new events continue the prefix chain
        // (seq count+1…, prev from the prefix tail) instead of restarting it.
        const audit = new AuditLedger(resume ? resume.audit_digest : undefined);
        // reasoning_effort snapshot: fresh runs collect it at admission;
        // resumed runs carry the checkpoint's snapshot verbatim.
        let effortDiagnostics = resume?.runtime_metadata ? [...resume.runtime_metadata] : [];
        // §7.3 逻辑调用硬上限（R-13：fix4/fixReview4 与 revise6/revise6Review 独立计数器）。
        // N0 comes from the frozen roster on resume (never from fresh config).
        const N0 = Math.max((resume ? resume.roles.deliberators : config.roles.deliberators).length, 2);
        // An omitted cap scales with N. An explicit value is kept. Resume
        // uses the frozen cap (already on c2) and does not recompute.
        if (!restored) {
            const patch = {};
            if (config.consensus_v2?.budget_cap_tokens === undefined)
                patch.budget_cap_tokens = defaultBudgetCapTokens(N0);
            if (config.consensus_v2?.K_select === undefined)
                patch.K_select = defaultKSelect(N0);
            if (patch.budget_cap_tokens !== undefined || patch.K_select !== undefined)
                c2 = { ...c2, ...patch };
        }
        const R = c2.refine_rounds;
        const Mworst = N0;
        // R-13：候补上限 —— 每审查入口最多 (MAX_CRITIC_ATTEMPTS-1)=1 次候补；
        // 审查入口：Phase 4 初审 (R×Mworst) + Phase 4 复核 (R×Mworst)
        const substituteCap = (MAX_CRITIC_ATTEMPTS - 1) * 2 * R * Mworst;
        const calls = new CallBudget({
            phase1: N0, phase2: N0, tiebreak: 1,
            // R-17：灰区只有初始 1 批；补位不触发新批次（不确定对保守不合并），故 cap=1。
            // 无 embedding 且候选池 ≤3 时，这一次调用用来判断全部成对。
            gray: 1,
            advocate: R * Mworst, critic: R * Mworst,
            fix4: R * Mworst, fixReview4: R * Mworst, substitute: substituteCap,
            select: 1, authorize: 1, riskDisposition: R * Mworst + 1,
            confirm: N0 * (1 + c2.confirm_revote_max),
            revise6: Math.max(c2.confirm_revote_max, 1),
            revise6Review: Math.max(c2.confirm_revote_max, 1),
        });
        if (restored)
            calls.restore(restored.calls);
        const tokens = new TokenBudget(c2.budget_cap_tokens);
        if (restored)
            tokens.restore(restored.tokens);
        // A caller-supplied scheduler owns its own seeding (JobManager passes
        // initialCallsMade); only an engine-built scheduler seeds here.
        const scheduler = opts.scheduler ?? new QuotaScheduler(200, undefined, resume ? { initialCallsMade: resume.calls_made } : {});
        // Frozen participant lookup (resume only): request config comes from
        // the checkpoint, never from current config — same rule as v1.
        const frozenById = new Map();
        if (resume) {
            for (const p of resume.frozen_roster.participants)
                frozenById.set(p.id, p);
        }
        const quotaOf = (id) => {
            const frozen = frozenById.get(id);
            if (frozen)
                return { ...frozen.quota, group: frozen.quota_group };
            const participant = config.participants[id];
            const conn = participant?.connection ? config.connections?.[participant.connection] : undefined;
            return { ...effectiveQuota(participant, conn), group: participant?.quota_group };
        };
        const ctx = {
            emit, parseErrors, phases, degraded, calls, tokens, usage, audit,
            // The engine builds the default scheduler; MCP injects one backed by its shared ledger.
            cfg: c2, topic, runId, scheduler, quotaOf,
            frozenE: restored ? [...restored.frozenE] : [],
            admission: restored ? { ...restored.admission } : null,
            startedAt,
        };
        // Item 4 slice 3: graceful-pause pending (v1 pattern, phase-keyed).
        // The holder's current pending is replaced at each phase start and
        // filled as that phase's calls settle; a resumed run restores
        // recorded calls verbatim (no charge, no new attempt, no audit
        // record) and re-issues only the absent ones. Restored failures stay
        // failures: a settled null is a settled outcome, not a retry ticket.
        // `what` keys are phase-prefixed by construction, so a stale pending
        // can never match a later phase's calls even if the phase gate below
        // were skipped.
        const resumePending = resume?.pending;
        /**
         * Item 4 slice 3 fix (astra round 1 P1): phase-2 ballot keys whose
         * restored response must NOT be reused because the frozen label map
         * is missing or invalid. Restoring ranks under a fresh shuffle
         * would silently re-target them; suppressing re-issues fresh.
         */
        const suppressedRestores = new Set();
        // A frozen label map is usable only if it covers exactly the current
        // proposal set, bijectively. Shared by the phase-2 suppression
        // pre-computation (before the pre-gate) and the phase-2 loop below —
        // the two MUST agree, or a ballot suppressed by one and restored by
        // the other would desynchronize the pre-gate's re-issue set.
        const isValidLabelMap = (reused, pids) => {
            if (reused === undefined)
                return false;
            const vals = Object.values(reused);
            return vals.length === pids.size && vals.every((v) => pids.has(v)) && new Set(vals).size === vals.length;
        };
        let pendingPhase = '';
        // Provider lookup for the phase-start frozen-docs pre-gate, declared
        // ahead of setPhasePending (which closes over it) and assigned at
        // provider resolution below (fresh) or roster rebuild (resume).
        let available;
        const setPhasePending = (phase) => {
            // Tracked unconditionally: restore gating is engine state (which
            // phase is executing), not holder state — a holder-less caller
            // (direct deliberateV2) must still restore, it just cannot pause.
            pendingPhase = phase;
            // A phase boundary settles every in-flight call of the previous
            // phase: clear the maps so a stale entry can never pollute the
            // next phase's pending record or let a later phase reuse an earlier
            // phase's gate-verified docs (round-2 item 6).
            inFlightCallDocs.clear();
            resumeVerifiedDocs.clear();
            const restored = resumePending?.phase === phase ? resumePending : undefined;
            if (opts.pendingHolder) {
                opts.pendingHolder.current = { phase, responses: { ...(restored?.responses ?? {}) } };
            }
            // Round-4 item 1: exact roster matching, NOT regex parsing.
            // Config ids may contain ':' (e.g. 'org:bob'), which [^:]+
            // cannot parse, and a deliberator literally named 'tiebreak'
            // collided with the role call's key. The role call is renamed
            // below to 'role:phase2:tiebreak' (a disjoint role namespace,
            // so no participant id can collide with it). Callers are the frozen
            // deliberators (ballots, phase-1 statements, phase-6 confirms
            // are all issued by deliberators); a what matching no
            // deliberator is a role call — those are sequential, so their
            // per-call gates (which know the real caller) run before
            // dispatch and the pre-gate defers identity to them (docs are
            // still verified here).
            const expectedCallerForWhat = (what) => {
                const deliberators = frozenRoster?.deliberators ?? [];
                for (const id of deliberators) {
                    if (what === `phase1:${id}` || what === `phase2:${id}`)
                        return id;
                    const prefix = `phase6:${id}:r`;
                    if (what.startsWith(prefix) && /^\d+$/.test(what.slice(prefix.length)))
                        return id;
                }
                return undefined;
            };
            // Round-2 item 2 phase-start pre-gate + item 3 carry-over: verify
            // EVERY unsettled frozen entry of this phase BEFORE any of its calls
            // is scheduled (per-call gates alone let an earlier call dispatch
            // before a later entry's mismatch is found), and carry the unsettled
            // entries into the in-flight map so a second pause before re-issue
            // still flushes them. Settled entries are skipped: their outputs
            // stand and their docs are never re-issued — EXCEPT phase-2
            // entries the labelMaps check will suppress (round-3 item 1b):
            // suppression is pre-computed before the phase-2 pre-gate, so
            // suppressed entries are verified like any unsettled entry. Runs
            // with or without a holder: the gate must refuse before scheduling
            // either way.
            if (restored?.callDocs) {
                for (const [what, entry] of Object.entries(restored.callDocs)) {
                    if (restored.responses?.[what] !== undefined && !suppressedRestores.has(what))
                        continue;
                    const expected = expectedCallerForWhat(what);
                    const callerId = expected ?? entry.snapshot.participantId;
                    if (expected !== undefined && entry.snapshot.participantId !== expected) {
                        throw new ResumeRefusedError(`checkpoint: frozen call docs for "${what}" belong to "${entry.snapshot.participantId}" but the call is issued by "${expected}"; refusing resume`);
                    }
                    const provider = available.get(callerId);
                    if (!provider) {
                        throw new ResumeRefusedError(`checkpoint: frozen call docs for unknown participant "${callerId}"; refusing resume`);
                    }
                    verifyResumeCallDocs(callerId, provider, what, entry);
                    inFlightCallDocs.set(what, entry);
                }
                syncCallDocs();
            }
        };
        // In-flight restricted-read call docs (spec §6), keyed by the call
        // key (`what`): captured at publish time via onCallSnapshot, frozen
        // into pendingHolder.current for the pause flush, verified on resume
        // for re-issued calls. Gate-verified docs for resumed re-issues are
        // reused exactly (single supplier invocation per re-issued call).
        const inFlightCallDocs = new Map();
        const resumeVerifiedDocs = new Map();
        const syncCallDocs = () => {
            const cur = opts.pendingHolder?.current;
            if (!cur)
                return;
            const docs = Object.fromEntries(inFlightCallDocs);
            if (Object.keys(docs).length > 0)
                cur.callDocs = docs;
            else
                delete cur.callDocs;
        };
        // Spec §6 resume gate, run before the call is scheduled: a re-issued
        // call with frozen docs verifies the supplier's docs against them.
        // Throws ResumeRefusedError refusing resume; the checkpoint is
        // untouched. No frozen entry means the call was never issued (fresh
        // call) — no gate. The snapshot's participant × phase must match this
        // call ('unknown' is the pre-fix legacy value and skips the phase
        // check, but the docs check still applies). Cache-aware: a phase-start
        // pre-gate that already verified this call's docs populates the cache,
        // and the per-call gate re-verifies against the cached docs instead of
        // calling the supplier a second time.
        const verifyResumeCallDocs = (providerId, provider, what, frozen) => {
            if (!frozen)
                return;
            const binding = provider.restrictedReadBinding?.();
            if (!binding)
                return;
            if (frozen.snapshot.participantId !== providerId) {
                throw new ResumeRefusedError(`checkpoint: frozen call docs for participant "${frozen.snapshot.participantId}" do not belong to "${providerId}"; refusing resume`);
            }
            // Round-3 item 5: 'unknown' is a legacy wildcard ONLY for
            // pre-fix empty-docs snapshots (empty manifest + unknown phase).
            const isLegacyUnknown = frozen.snapshot.phase === 'unknown' && frozen.manifest.entries.length === 0;
            if (!isLegacyUnknown && frozen.snapshot.phase !== pendingPhase) {
                throw new ResumeRefusedError(`checkpoint: frozen call docs phase "${frozen.snapshot.phase}" does not match current phase "${pendingPhase}"; refusing resume`);
            }
            const cached = resumeVerifiedDocs.get(what);
            if (cached) {
                const cachedCheck = verifyCallDocs(frozen.snapshot, frozen.manifest, cached);
                if (!cachedCheck.ok) {
                    throw new ResumeRefusedError(`checkpoint: frozen call docs mismatch for participant "${providerId}" on resume (${cachedCheck.reason}); refusing resume`);
                }
                return;
            }
            const fresh = opts.restrictedReadDocs?.(providerId, pendingPhase) ?? [];
            const check = verifyCallDocs(frozen.snapshot, frozen.manifest, fresh);
            if (!check.ok) {
                throw new ResumeRefusedError(`checkpoint: frozen call docs mismatch for participant "${providerId}" on resume (${check.reason}); refusing resume`);
            }
            resumeVerifiedDocs.set(what, fresh);
        };
        const recordPending = (what, resp) => {
            const cur = opts.pendingHolder?.current;
            if (cur && cur.phase === pendingPhase) {
                cur.responses = { ...(cur.responses ?? {}), [what]: resp };
            }
            // Settled: drop the in-flight entry so it cannot leak into a
            // later phase's pending record. (Abort-cancelled calls skip
            // recordPending, so their entries survive for the pause flush.)
            inFlightCallDocs.delete(what);
            syncCallDocs();
        };
        const callTimeoutOf = (providerId) => {
            const participant = config.participants[providerId];
            const connection = participant?.connection ? config.connections?.[participant.connection] : undefined;
            return resolveCallTimeoutMs(participant?.call_timeout_ms, connection?.call_timeout_ms);
        };
        const call = async (cls, providerId, provider, prompt, what, extra = {}) => {
            const restored = resumePending?.phase === pendingPhase && !suppressedRestores.has(what)
                ? resumePending.responses?.[what]
                : undefined;
            if (restored) {
                return restored.ok ? (restored.text ?? null) : null;
            }
            // Spec §6 resume gate (see verifyResumeCallDocs above): re-issued
            // calls with frozen docs verify before scheduling.
            verifyResumeCallDocs(providerId, provider, what, resumePending?.phase === pendingPhase ? resumePending.callDocs?.[what] : undefined);
            const verifiedDocs = resumeVerifiedDocs.get(what);
            const limit = callTimeoutOf(providerId);
            const text = await meteredCall(ctx, cls, providerId, provider, prompt, what, {
                scheduler: ctx.scheduler, timeoutMs: extra.timeoutMs === undefined ? limit : Math.min(extra.timeoutMs, limit),
                // Per-call docs bound to participant × current phase (spec §6):
                // pendingPhase is set by setPhasePending at each phase's start, so
                // every fresh call carries its own phase key. Restored calls return
                // above and never reach the supplier. A gate-verified re-issue
                // reuses exactly the verified docs.
                docs: verifiedDocs ?? opts.restrictedReadDocs?.(providerId, pendingPhase),
                phase: pendingPhase,
                onCallSnapshot: (snap) => { inFlightCallDocs.set(what, snap); syncCallDocs(); },
            });
            // A run-level abort must not be recorded as a settled absence.
            // meteredCall rethrows it; this check covers a null return that
            // raced the abort. The outer catch rethrows so JobManager can
            // pause (shutdown) or stop (max_duration) instead of settling a
            // blocked result over the checkpoint.
            if (currentSignal()?.aborted)
                throw abortError(currentSignal());
            // Record settled outcomes only: an abort-cancelled call is NOT a
            // settled failure — it must be re-issued on resume.
            recordPending(what, text !== null ? { ok: true, text } : { ok: false, error: 'provider call failed' });
            return text;
        };
        // ---- Cross-phase products (restored or built by their phase) ----
        // Definite-assignment is honest here, not a shortcut: the validator
        // guarantees each completed phase's products, and the phase guards
        // below run every uncompleted phase before its products are read.
        let proposals;
        let proposalById;
        let proposalIds;
        let E;
        let W_E;
        let validBallots;
        let ranked;
        let selected;
        let K_eff;
        let directions;
        let candidateCatalog;
        let dirIndex;
        let dirById;
        let grayPairsUsed;
        let phase2Supermajority;
        let refined;
        let directionBlocked;
        let viable;
        let selectedDirectionId;
        let decisionRationale;
        let finalPkg;
        let dissentItems;
        let mergedIds;
        let snapshot;
        let material_hash;
        let materialVersion;
        let confirmRound;
        let revotesUsed;
        let finalA;
        let respondents;
        let accepts;
        let confirmVotes = [];
        let level;
        let authorized;
        /** Frozen roster (fresh: built at admission; resume: from the checkpoint). Set before any checkpoint emits. */
        let frozenRoster;
        const rebuildProposalIndex = () => {
            proposalById = new Map(proposals.map((p) => [p.proposal_id, p]));
            proposalIds = new Set(proposals.map((p) => p.proposal_id));
        };
        const rebuildDirectionIndex = () => {
            dirById = new Map(candidateCatalog.map((d) => [d.direction_id, d]));
        };
        /** proposal_id → direction_id (Phase 3 mapping; identity before Phase 3 runs). */
        const dirOf = (pid) => dirIndex.get(pid) ?? pid;
        /** Representative proposal of the selected direction (derived, never stored). */
        const repProposal = () => proposalById.get(dirById.get(selectedDirectionId).representative);
        /** Final package snapshot builder (hoisted from Phase 5: Phase 6 revisions rebuild it too). */
        const buildSnapshot = () => ({
            version: materialVersion,
            selected_direction_id: selectedDirectionId,
            conclusion: finalPkg.conclusion,
            action_items: finalPkg.actions.map((a) => ({ ...a, risk_refs: [...a.risk_refs] })),
            key_constraints: {
                goal: repProposal().data.goal,
                constraints: [...repProposal().data.constraints],
                numeric_conditions: [...repProposal().data.numeric_conditions],
            },
            risks: risks.map((r) => structuredClone(r)),
            dissent: dissentItems.map((x) => ({ ...x })),
        });
        const riskIds = () => new Set(risks.map((r) => r.source_risk_id));
        const dirRisks = (d) => risks.filter((r) => d.members.includes(r.origin) || r.origin === d.direction_id);
        // Restore cross-phase products (validated above). Derivations that
        // the fresh path records as audit events (frozen_E, phase2_
        // supermajority) are NOT re-recorded: the prefix already has them.
        if (restored) {
            proposals = structuredClone(restored.proposals);
            // Restore the fresh-run aliasing: phase 1 pushes the SAME risk
            // objects into the global table and into each proposal envelope,
            // so a phase-4 handling update lands on both. JSON round-trip
            // duplicates them; re-link by source_risk_id, or a resumed run's
            // checkpoint at the next boundary would diverge from a fresh
            // run's (stale handling on the envelope copy) even though the
            // deliberation outcome is identical.
            {
                // Fail-closed: the validator already enforces the 1:1 mapping,
                // so a miss here is corruption, never a case for a silent copy.
                const byRiskId = new Map(risks.map((r) => [r.source_risk_id, r]));
                for (const p of proposals) {
                    p.risks = p.risks.map((r) => {
                        const g = byRiskId.get(r.source_risk_id);
                        if (!g)
                            throw new Error(`checkpoint: proposal risk "${r.source_risk_id}" has no global risk record`);
                        return g;
                    });
                }
            }
            rebuildProposalIndex();
            E = [...restored.frozenE];
            W_E = E.length;
            if (resumePhaseIdx >= 1) {
                validBallots = structuredClone(restored.validBallots);
                ranked = structuredClone(restored.ranked);
                selected = structuredClone(restored.selected);
                K_eff = restored.K_eff;
            }
            if (resumePhaseIdx >= 2) {
                const toDirection = (d) => ({ ...d, authorSet: new Set(d.authorSet) });
                directions = restored.directions.map(toDirection);
                candidateCatalog = restored.candidateCatalog.map(toDirection);
                dirIndex = new Map(restored.dirIndex);
                rebuildDirectionIndex();
                grayPairsUsed = restored.grayPairsUsed;
                phase2Supermajority = directions.find((d) => 3 * d.top1 >= 2 * W_E)?.direction_id ?? null;
            }
            if (resumePhaseIdx >= 3) {
                refined = new Map(restored.refined.map(([id, r]) => [id, {
                        actions: structuredClone(r.actions), conclusion: r.conclusion, peerReview: r.peerReview,
                    }]));
                directionBlocked = new Set(restored.directionBlocked);
                viable = restored.viable.map((id) => dirById.get(id));
            }
            if (resumePhaseIdx >= 4) {
                selectedDirectionId = restored.selectedDirectionId;
                decisionRationale = restored.decisionRationale;
                finalPkg = structuredClone(restored.finalPkg);
                dissentItems = structuredClone(restored.dissentItems);
                mergedIds = new Set(restored.mergedIds);
                snapshot = structuredClone(restored.snapshot);
                material_hash = restored.material_hash;
                materialVersion = restored.materialVersion;
            }
            if (resumePhaseIdx >= 5) {
                confirmRound = restored.confirmRound;
                revotesUsed = restored.revotesUsed;
                finalA = restored.finalA;
                respondents = restored.respondents;
                accepts = [...restored.accepts];
                confirmVotes = restored.confirmVotes ? structuredClone(restored.confirmVotes) : [];
                level = restored.level;
                authorized = restored.authorized;
            }
            frozenRoster = resume.frozen_roster;
        }
        // ---- Checkpoint emission (phase boundaries only) ----
        const toDirectionSnapshot = (d) => ({ ...d, authorSet: [...d.authorSet] });
        const buildV2State = (phase) => {
            const idx = V2_PHASE_ORDER.indexOf(phase);
            if (!ctx.admission)
                throw new Error('checkpoint: admission missing at checkpoint time');
            const state = {
                startedAt,
                runId,
                admission: { ...ctx.admission },
                phases: phases.map((p) => ({ ...p })),
                parseErrors: [...parseErrors],
                degraded: degraded.map((d) => ({ ...d })),
                frozenE: [...ctx.frozenE],
                consensus_v2: { ...c2 },
                calls: calls.snapshot(),
                tokens: tokens.snapshot(),
                usage: structuredClone(usage),
                risks: structuredClone(risks),
                pendingRisks: structuredClone(pendingRisks),
                finalGaps: structuredClone(finalGaps),
                finalGapsBlock,
            };
            if (idx >= 0)
                state.proposals = structuredClone(proposals);
            if (idx >= 1) {
                state.validBallots = structuredClone(validBallots);
                state.ranked = structuredClone(ranked);
                state.selected = structuredClone(selected);
                state.K_eff = K_eff;
            }
            if (idx >= 2) {
                state.directions = directions.map(toDirectionSnapshot);
                state.candidateCatalog = candidateCatalog.map(toDirectionSnapshot);
                state.dirIndex = [...dirIndex.entries()];
                state.grayPairsUsed = grayPairsUsed;
            }
            if (idx >= 3) {
                state.refined = [...refined.entries()].map(([id, r]) => [id, {
                        actions: structuredClone(r.actions), conclusion: r.conclusion, peerReview: r.peerReview,
                    }]);
                state.directionBlocked = [...directionBlocked];
                state.viable = viable.map((d) => d.direction_id);
            }
            if (idx >= 4) {
                state.selectedDirectionId = selectedDirectionId;
                state.decisionRationale = decisionRationale;
                state.finalPkg = structuredClone(finalPkg);
                state.dissentItems = structuredClone(dissentItems);
                state.mergedIds = [...mergedIds];
                state.snapshot = structuredClone(snapshot);
                state.material_hash = material_hash;
                state.materialVersion = materialVersion;
            }
            if (idx >= 5) {
                // A phase6 checkpoint is emitted only after final_validation,
                // which a null level never reaches (it ends the run first).
                if (level === null)
                    throw new Error('checkpoint: consensus level missing at checkpoint time');
                state.confirmRound = confirmRound;
                state.revotesUsed = revotesUsed;
                state.finalA = finalA;
                state.respondents = respondents;
                state.accepts = [...accepts];
                state.confirmVotes = confirmVotes.map((v) => ({ ...v }));
                state.level = level;
                state.authorized = authorized;
            }
            return state;
        };
        function emitCheckpointFor(phase) {
            if (!opts.onCheckpoint || !opts.checkpointJobId)
                return;
            if (!frozenRoster)
                throw new Error('checkpoint: frozen roster missing at checkpoint time');
            opts.onCheckpoint({
                schema_version: 1,
                job_id: opts.checkpointJobId,
                protocol: 'v2',
                phase,
                state: buildV2State(phase),
                audit_digest: { count: audit.totalEvents, tail: audit.snapshot().chain_head },
                calls_made: scheduler.callsMade,
                topic,
                roles: { deliberators: [...frozenRoster.deliberators], decider: frozenRoster.decider },
                frozen_roster: frozenRoster,
                runtime_metadata: effortDiagnostics.length > 0 ? [...effortDiagnostics] : undefined,
                updated_at: new Date().toISOString(),
            });
        }
        // 配置快照（脱敏）入审计（R-19）。仅 fresh 局记录：续跑局的前缀
        // 已有此事件；重记不仅重复，还会用当前配置的 roles（可能已被
        // 用户改过）覆盖冻结 roles 的事实，造成审计误导。
        if (!restored)
            audit.record('config_snapshot', {
                run_id: runId, topic_hash: sha256Hex(topic).slice(0, 16),
                consensus_v2: { ...c2 },
                deliberators: config.roles.deliberators, decider: config.roles.decider,
            });
        const tokenUsage = () => ({
            estimated: tokens.consumed,
            upperBound: tokens.bound,
            cap: c2.budget_cap_tokens,
        });
        const baseFields = (extra) => ({
            topic,
            stop_reason: extra.stop_reason,
            conclusion: extra.conclusion ?? '',
            confidence: 'unknown',
            dissent: [],
            participants: [...ctx.frozenE], // R-19：所有终态保留冻结 E
            degraded,
            phases,
            risks: [...risks, ...pendingRisks],
            parseErrors,
            callsMade: calls.total,
            tokenUsage: tokenUsage(),
            usage,
            informationGaps: finalGaps,
            gapsBlockConclusion: finalGapsBlock,
            confirmation_votes: confirmVotes.map((v) => ({ ...v })),
            audit: audit.snapshot(),
            startedAt,
            finishedAt: new Date().toISOString(),
        });
        const blocked = (reason, detail, stopReason, extra = {}) => {
            // 未指名时：校验失败不是 quorum 失败。调用方显式传入（如 round_cap）优先。
            const stop = stopReason ?? (reason === 'validation_failed' ? 'validation_failed' : 'quorum_failed');
            emit(`blocked: ${reason} — ${detail}`);
            audit.record('terminal', { status: 'blocked', block_reason: reason, stop_reason: stop });
            return blockedResult({ ...baseFields({ stop_reason: stop, conclusion: extra.conclusion ?? detail }), block_reason: reason });
        };
        const deadlock = (detail) => {
            emit(`deadlock: ${detail}`);
            audit.record('terminal', { status: 'deadlock', stop_reason: 'undecidable' });
            return deadlockResult({
                ...baseFields({ stop_reason: 'undecidable', conclusion: detail }),
                block_reason: 'undecidable',
            });
        };
        try {
            // ---- 1. Admission (fresh) or frozen-roster rebuild (resume) ----
            let deliberators;
            // Narrowed to AIProvider by the unavailable-decider guard below (fresh) / getP (resume).
            let deciderProvider;
            let deciderId;
            if (resume) {
                frozenRoster = resume.frozen_roster;
                if (frozenRoster.participants.some((p) => p.base_url_auth_stripped)) {
                    throw new ResumeRefusedError('checkpoint: frozen base_url carried embedded auth; refusing resume');
                }
                // Pre-scheduling credential boundary (mirrors v1): a frozen
                // participant whose credential no longer resolves refuses the
                // whole resume BEFORE any call is scheduled (never charge first,
                // fail later). Availability is NOT re-probed for outages:
                // membership comes from the frozen roster, so a post-crash outage
                // cannot change the participant set. Gateway is the exception
                // below — its check is local credential admission, not a probe.
                const create = opts.createProvider ?? createProvider;
                const providers = new Map();
                for (const p of frozenRoster.participants) {
                    const current = config.participants[p.id];
                    if (!current) {
                        throw new ResumeRefusedError(`checkpoint: participant "${p.id}" is no longer configured; refusing resume`);
                    }
                    if (p.had_credential && (current.api_key === undefined || current.api_key === '')) {
                        throw new ResumeRefusedError(`checkpoint: credential for participant "${p.id}" no longer resolves; refusing resume`);
                    }
                    if (p.restricted_read && !current.restricted_read) {
                        throw new ResumeRefusedError(`checkpoint: restricted_read for participant "${p.id}" is no longer configured; refusing resume`);
                    }
                    // Gateway binding gate (round-2 fix, mirrors v1): frozen
                    // connection name + identity must match current declarations.
                    if (p.transport === 'gateway') {
                        if (p.connection === undefined || p.connection !== current.connection) {
                            throw new ResumeRefusedError(`checkpoint: gateway participant "${p.id}" connection changed or missing; refusing resume`);
                        }
                        const binding = checkResumedConnectionBinding(p, config.connections, config.auth);
                        if (!binding.ok) {
                            throw new ResumeRefusedError(`checkpoint: connection binding changed for participant "${p.id}" (${binding.reason}); refusing resume`);
                        }
                    }
                    const cfg = {
                        transport: p.transport,
                        model: p.model,
                        base_url: p.base_url,
                        reasoning_effort: p.reasoning_effort,
                        system_prompt: p.system_prompt,
                        quota: p.quota,
                        quota_group: p.quota_group,
                        free_tier: p.free_tier,
                        // Frozen sandbox directories govern. The proxy is the current
                        // connection endpoint (ephemeral, like credentials), never a
                        // proxy_url frozen inside restricted_read.
                        connection: p.transport === 'gateway' ? p.connection : (current.connection ?? p.connection),
                        restricted_read: p.restricted_read ? {
                            ...(p.restricted_read.home_dir !== undefined ? { home_dir: p.restricted_read.home_dir } : {}),
                            ...(p.restricted_read.cover_dirs !== undefined ? { cover_dirs: p.restricted_read.cover_dirs } : {}),
                            ...(p.restricted_read.keep_dirs !== undefined ? { keep_dirs: p.restricted_read.keep_dirs } : {}),
                        } : undefined,
                        api_key: current.api_key,
                    };
                    const provider = create(p.id, cfg, p.reasoning_effort);
                    // Local credential admission only (see the comment above). An
                    // inadmissible gateway credential refuses resume before any call.
                    if (p.transport === 'gateway') {
                        const status = await provider.checkAvailability();
                        if (!status.available) {
                            throw new ResumeRefusedError(`checkpoint: gateway participant "${p.id}" is not admissible (${status.detail ?? status.reason ?? 'no_auth'}); refusing resume`);
                        }
                    }
                    providers.set(p.id, provider);
                }
                // Spec §6 resume gate: re-verify evidence for every frozen-roster
                // participant against the rebuilt provider BEFORE any scheduling.
                for (const p of frozenRoster.participants) {
                    const provider = providers.get(p.id);
                    const verdict = isAdmissibleProvider(provider, opts.evidenceByParticipant?.[p.id]);
                    if (!verdict.verified) {
                        throw new ResumeRefusedError(`checkpoint: restricted-read evidence re-verification failed for participant "${p.id}" on resume; refusing resume (${verdict.detail ?? verdict.reason ?? 'evidence'})`);
                    }
                }
                const getP = (id) => {
                    const pr = providers.get(id);
                    if (!pr)
                        throw new Error(`checkpoint: frozen roster is missing provider for "${id}"`);
                    return pr;
                };
                available = providers;
                deliberators = frozenRoster.deliberators.map((id) => ({ id, provider: getP(id) }));
                deciderId = frozenRoster.decider;
                deciderProvider = getP(deciderId);
                // Budgets, audit prefix and frozen E were restored above; the
                // admission audit events already live in the prefix — never
                // re-record them. Effort diagnostics carry over verbatim.
                opts.onEffortDiagnostics?.(effortDiagnostics);
            }
            else {
                // ---- 准入：resolve deliberators + decider ----
                const needed = [...new Set([...config.roles.deliberators, config.roles.decider])];
                // reasoning_effort snapshot (runtime spec §2): collect each
                // participant's frozen diagnostic as its provider is constructed;
                // the snapshot freezes here, at run preparation, and is handed to
                // reporting surfaces only — never to protocol decisions.
                const seenEffort = new Set();
                const resolved = await resolveParticipants(needed, config.participants, opts.createProvider, {
                    onProvider: (provider) => {
                        const d = getEffortDiagnostic(provider);
                        if (d && !seenEffort.has(d.participant)) {
                            seenEffort.add(d.participant);
                            effortDiagnostics.push(d);
                        }
                    },
                });
                opts.onEffortDiagnostics?.(effortDiagnostics);
                available = new Map(resolved.filter((r) => r.status.available).map((r) => [r.id, r.provider]));
                for (const r of resolved.filter((r) => !r.status.available)) {
                    degraded.push({ id: r.id, reason: r.status.reason, detail: r.status.detail });
                    emit(`participant ${r.id} unavailable (${r.status.reason}), excluded`);
                }
                // ---- restricted-read evidence admission (spec §8): tool-free transports
                // pass by construction; CLI transports need verified evidence for this
                // implementation + config. Failure blocks the whole session (v1 differs:
                // it excludes-and-continues) ----
                const evidenceOffenders = [];
                for (const r of resolved) {
                    if (!needed.includes(r.id) || !r.status.available)
                        continue;
                    const verdict = isAdmissibleProvider(r.provider, opts.evidenceByParticipant?.[r.id]);
                    audit.record('evidence_check', { participant: r.id, transport: r.provider.transport, toolPolicy: r.provider.toolPolicy ?? 'unknown', verified: verdict.verified });
                    if (!verdict.verified)
                        evidenceOffenders.push(`${r.id} (transport=${r.provider.transport}, ${verdict.detail ?? verdict.reason ?? 'evidence'})`);
                }
                if (evidenceOffenders.length > 0) {
                    phases.push({ phase: 'admission', status: 'failed', detail: 'evidence' });
                    return blocked('provider_failure', `restricted-read evidence admission failed: ${evidenceOffenders.join('; ')}. ` +
                        `v2 requires tool-free transports or CLI transports with verified restricted-read evidence for this implementation + config.`, 'quorum_failed');
                }
                deliberators = config.roles.deliberators
                    .map((id) => ({ id, provider: available.get(id) }))
                    .filter((x) => x.provider);
                deciderProvider = available.get(config.roles.decider);
                if (!deciderProvider) {
                    return blocked('provider_failure', `Decider "${config.roles.decider}" unavailable and no fallback is configured.`);
                }
                deciderId = config.roles.decider;
                // ---- R-01 预算准入：名义估算 + 上界，原子检查（零调用前） ----
                try {
                    const specs = estimateAdmissionInputs(topic, N0, c2.k_top, c2.confirm_revote_max, c2.gray_zone_batch, c2.max_pairs, R);
                    const { upper, nominal } = tokens.admit(specs);
                    ctx.admission = { upper, nominal };
                    audit.record('budget_admission', { upper, nominal, cap: c2.budget_cap_tokens, specs: specs.map((s) => ({ cls: s.cls, logicalMax: s.logicalMax, inputEst: s.inputEst })) });
                    emit(`budget admitted: nominal≈${nominal} tokens, upper=${upper} (cap ${c2.budget_cap_tokens})`);
                }
                catch (err) {
                    if (err instanceof BudgetExceeded) {
                        phases.push({ phase: 'admission', status: 'failed', detail: 'budget' });
                        audit.record('budget_admission_failed', { detail: err.detail ?? err.message });
                        return blocked('budget_exhausted', err.detail ?? err.message, 'budget_exhausted');
                    }
                    throw err;
                }
                // Frozen roster: explicit projection only — api_key never copied,
                // URL-embedded auth stripped with a flag (resume refuses it).
                const frozenParticipants = [];
                const seenFrozen = new Set();
                for (const id of [...deliberators.map((d) => d.id), deciderId]) {
                    if (seenFrozen.has(id))
                        continue;
                    seenFrozen.add(id);
                    frozenParticipants.push(projectFrozenParticipant(id, config.participants[id], config.connections, config.auth));
                }
                frozenRoster = {
                    deliberators: deliberators.map((d) => d.id),
                    decider: deciderId,
                    degraded: [...degraded],
                    participants: frozenParticipants,
                };
            }
            // Admission settled: the roster outputs never change after this
            // point, so a const alias preserves narrowing inside phase closures
            // (a let read inside a closure would stay possibly-undefined).
            const deciderP = deciderProvider;
            /**
             * R-08：批评者看到的完整风险材料 —— 含主张者的 handling、linked_actions
             * 及关联行动正文（去标识），并绑定草案版本哈希，审查结论只对该版本有效。
             * （定义在 Phase 4 循环外，Phase 4 与 Phase 6 共用。）
             */
            const criticBlockerIds = (list) => list.filter((r) => r.severity === 'blocker').map((r) => r.source_risk_id);
            const riskTextFull = (list, actions, draftHash) => list.map((r) => {
                const linkedDesc = (r.linked_actions ?? []).map((aid) => {
                    const a = actions.find((x) => x.id === aid);
                    return a ? `${aid}「${a.text.slice(0, 100)}」` : `${aid}（未知行动）`;
                }).join('；') || '（未关联行动）';
                return [
                    `- ${r.source_risk_id} [${r.severity}/${r.status}]: ${r.text}`,
                    `  主张者处理意见：${r.handling ?? '（未提供）'}`,
                    `  关联行动：${linkedDesc}`,
                    `  草案版本：${draftHash}`,
                    `  处理版本：${r.handling_draft_hash ?? '（无有效处理）'}`,
                ].join('\n');
            }).join('\n') || '(无)';
            // 每方向淘汰前至多一次，最终包至多一次；与准入/调用预算使用相同上限。
            const disposeOpenBlockers = async (d, actions, scope, mayReject, what) => {
                const open = scope.filter((r) => r.status === 'open' && r.severity === 'blocker');
                if (open.length === 0)
                    return;
                const draftHash = actionDraftHash(actions);
                const env = proposalById.get(d.representative);
                const material = canonicalize({
                    direction_id: d.direction_id, draft_hash: draftHash, proposal: env.data,
                    action_items: actions,
                    source_proposals: [...new Set(open.map((r) => r.origin))]
                        .map((origin) => proposalById.get(origin)?.data).filter((p) => !!p),
                });
                audit.record('risk_disposition_pending', { direction: d.direction_id, draft_hash: draftHash, risk_ids: open.map((r) => r.source_risk_id), what });
                // 用户权限只能由 host 的明确批准回调提供，模型不能代替用户批准。
                if (c2.risk_accept_authority === 'user' && opts.requestRiskDecisions) {
                    const decisions = await opts.requestRiskDecisions({
                        topic, direction_id: d.direction_id, draft_hash: draftHash,
                        action_items: structuredClone(actions), risks: structuredClone(open),
                    });
                    applyRiskDecisions(decisions, open, actions, 'user', true, mayReject, what, ctx);
                }
                const remaining = open.filter((r) => r.status === 'open');
                if (remaining.length === 0 || (c2.risk_accept_authority === 'user' && mayReject.size === 0))
                    return;
                const text = await call('riskDisposition', deciderId, deciderP, RISK_DISPOSITION_PROMPT(topic, material, riskTextFull(remaining, actions, draftHash), c2.risk_accept_authority === 'decider'), what);
                const raw = parseJsonBlock(text, ctx, what);
                applyRiskDecisions(raw?.risk_decisions, remaining, actions, deciderId, c2.risk_accept_authority === 'decider', mayReject, what, ctx);
            };
            // ---- Phase 1：独立发言 ----
            if (!completed('phase1')) {
                setPhasePending('phase1');
                emit('phase 1/6: independent proposals (blind)');
                const p1 = await Promise.all(deliberators.map(async ({ id, provider }) => {
                    const text = await call('phase1', id, provider, PHASE1_PROMPT(topic), `phase1:${id}`);
                    const data = validateProposalFields(parseJsonBlock(text, ctx, `phase1:${id}`), ctx, id);
                    if (data) {
                        audit.record('model_output', {
                            cls: 'phase1', provider: id, what: `phase1:${id}`,
                            output_hash: sha256Hex(text ?? '').slice(0, 16), output_len: (text ?? '').length,
                        });
                    }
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
                proposals = okP1.map((x, i) => {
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
                rebuildProposalIndex();
                // ---- 冻结 E + quorum 准入 ----
                E = proposals.map((p) => p.author);
                ctx.frozenE = [...E];
                W_E = E.length; // 等权
                const q = checkQuorum(E.length, E.length, c2.quorum_min);
                if (!q.ok) {
                    phases.push({ phase: 'admission', status: 'failed', detail: q.reason });
                    return blocked('quorum_not_met', q.reason);
                }
                audit.record('frozen_E', { E, W_E });
                emit(`frozen E: ${E.join(',')}`);
                emitCheckpointFor('phase1');
            }
            // ---- Phase 2：摘要盲投 ----
            if (!completed('phase2')) {
                // Round-3 item 1b: the pre-gate runs before the labelMaps loop,
                // but suppression (a restored ballot re-issued fresh under a new
                // shuffle) is decided by that loop. Pre-compute suppression with
                // the SAME validity formula, so the pre-gate verifies suppressed
                // entries like any unsettled entry; the loop later re-adds the
                // same keys (Set.add is idempotent) and drops the seeded holder
                // copies.
                if (resumePending?.phase === 'phase2') {
                    const pids = new Set(proposals.map((x) => x.proposal_id));
                    for (const p of proposals) {
                        const key = `phase2:${p.author}`;
                        if (resumePending.responses?.[key] !== undefined
                            && !isValidLabelMap(resumePending.labelMaps?.[p.author], pids)) {
                            suppressedRestores.add(key);
                        }
                    }
                }
                setPhasePending('phase2');
                emit('phase 2/6: blind ballot on summaries');
                // Item 4 slice 3: the anonymized label mapping is per-voter
                // randomness that ballot interpretation depends on. A resumed run
                // must reuse the paused run's maps (for every voter, restored or
                // not — all ballots of one run are interpreted under one map set),
                // or re-shuffling would silently re-target restored voters' ranked
                // labels. Maps are computed once here and frozen into the holder,
                // so a second pause during the resumed phase 2 keeps them. Fresh
                // prompts are byte-identical to before: labels are assigned in
                // LABELS order over the shuffled ids, and materials iterate in
                // label order, which is the same sequence as the old code.
                const labelMaps = new Map();
                for (const p of proposals) {
                    const key = `phase2:${p.author}`;
                    const reused = resumePending?.phase === 'phase2' ? resumePending.labelMaps?.[p.author] : undefined;
                    const restoredResp = resumePending?.phase === 'phase2' ? resumePending.responses?.[key] : undefined;
                    const mapping = new Map();
                    // A frozen map is usable only if it covers exactly the current
                    // proposal set, bijectively. Anything else (missing, truncated,
                    // or pointing at unknown proposals) cannot interpret a saved
                    // ballot: suppress the restore and re-issue fresh under a new
                    // shuffle instead of silently re-targeting the saved ranks.
                    // (Proposals are restored from the checkpoint, so the current
                    // set IS the paused run's set; the check is exact, not fuzzy.)
                    const pids = new Set(proposals.map((x) => x.proposal_id));
                    const validMap = isValidLabelMap(reused, pids);
                    if (validMap) {
                        for (const [label, pid] of Object.entries(reused))
                            mapping.set(label, pid);
                    }
                    else {
                        if (restoredResp) {
                            suppressedRestores.add(key);
                            // Drop the seeded copy from the holder too, or a second
                            // pause would re-flush the saved text paired with this run's
                            // fresh map — the same mismatch, one pause later.
                            const cur = opts.pendingHolder?.current;
                            if (cur && cur.phase === 'phase2' && cur.responses?.[key] !== undefined) {
                                delete cur.responses[key];
                            }
                        }
                        const others = shuffled(proposals.map((x) => x.proposal_id));
                        others.forEach((pid, i) => mapping.set(LABELS[i], pid));
                    }
                    labelMaps.set(p.author, mapping);
                }
                if (opts.pendingHolder?.current?.phase === 'phase2') {
                    opts.pendingHolder.current.labelMaps = Object.fromEntries([...labelMaps.entries()].map(([voter, m]) => [voter, Object.fromEntries(m)]));
                }
                const ballotResults = await Promise.all(proposals.map(async (p) => {
                    const labelToProposal = labelMaps.get(p.author);
                    const ownLabel = [...labelToProposal.entries()].find(([, pid]) => pid === p.proposal_id)[0];
                    const materials = [...labelToProposal.entries()].map(([label, pid]) => {
                        const env = proposalById.get(pid);
                        return {
                            label,
                            summary: env.data.summary,
                            keyRisks: env.data.key_risks.map((r) => `${r.text} (${r.severity})`).join('; ') || '无',
                            appliesWhen: env.data.applies_when || '未声明',
                            notAppliesWhen: env.data.not_applies_when || '未声明',
                        };
                    });
                    audit.record('ballot_materials', {
                        voter: p.author,
                        mapping: Object.fromEntries(labelToProposal), // 审计层保留匿名映射（R-19）
                    });
                    const provider = available.get(p.author);
                    const text = await call('phase2', p.author, provider, PHASE2_PROMPT(topic, materials, ownLabel, c2.k_top), `phase2:${p.author}`);
                    const raw = parseJsonBlock(text, ctx, `phase2:${p.author}`);
                    const check = validateBallot(raw, {
                        voterId: p.author,
                        ownProposalId: p.proposal_id,
                        labelToProposal,
                        kTop: c2.k_top,
                    });
                    if (!check.ok) {
                        ctx.parseErrors.push(`phase2:${p.author}: invalid ballot (${check.errors.join('; ')})`);
                        audit.record('invalid_ballot', { voter: p.author, errors: check.errors });
                        return null;
                    }
                    audit.record('valid_ballot', {
                        voter: p.author,
                        ranked: check.ballot.rankedIds,
                        scores: check.ballot.scoresById,
                        abstain: check.ballot.rankedIds.length === 0,
                    });
                    return check.ballot;
                }));
                validBallots = ballotResults.filter((b) => b !== null);
                // R-03：quorum 只计合法且非弃权的票；弃权保留为审计记录
                const nonAbstain = validBallots.filter((b) => b.rankedIds.length > 0).length;
                const abstains = validBallots.length - nonAbstain;
                const q2 = checkQuorum(E.length, nonAbstain, c2.quorum_min);
                if (!q2.ok) {
                    phases.push({ phase: 'phase2', status: 'failed', detail: q2.reason });
                    return blocked('quorum_not_met', `${q2.reason}（${abstains} abstain 不计入 quorum，§4.2）`);
                }
                phases.push({
                    phase: 'phase2',
                    status: validBallots.length === E.length ? 'ok' : 'partial',
                    detail: `${validBallots.length}/${E.length} valid ballots (${nonAbstain} voting, ${abstains} abstain)`,
                });
                // 聚合 + 多数保护 + K_eff（有效票 = 非弃权合法票）
                const agg0 = aggregateBallots(validBallots);
                ranked = rankCandidates(agg0);
                const supported = ranked.filter((c) => c.top1 > 0).length;
                if (supported === 0) {
                    phases.push({ phase: 'phase2', status: 'failed', detail: 'no supported candidates' });
                    return blocked('no_candidates', 'No candidate received any top-1 vote.');
                }
                K_eff = Math.min(c2.K_select, supported);
                const protectedSet = majorityProtected(ranked, nonAbstain);
                // 边界平票：取前 K_eff 时若平票组横跨边界 → decider 裁决（有界 1 次）
                selected = ranked.slice(0, K_eff);
                {
                    const boundary = ranked[K_eff];
                    const lastIn = selected[selected.length - 1];
                    const straddles = boundary !== undefined && lastIn !== undefined &&
                        boundary.top1 === lastIn.top1 && boundary.score === lastIn.score && boundary.proposalId !== lastIn.proposalId;
                    if (straddles) {
                        const tied = ranked.filter((c) => c.top1 === lastIn.top1 && c.score === lastIn.score).map((c) => c.proposalId);
                        emit(`tie at selection boundary (${tied.join(',')}), decider tie-break`);
                        const text = await call('tiebreak', deciderId, deciderProvider, TIEBREAK_PROMPT(topic, tied), 'role:phase2:tiebreak');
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
                            audit.record('tiebreak', { tied, ordered });
                        }
                        else {
                            // 失败 → 保留全部并列（实际候选数可超 K；预算按候选池覆盖，R-13）
                            ctx.parseErrors.push('phase2:tiebreak failed or invalid, keeping all tied');
                            audit.record('tiebreak_failed', { tied });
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
                        audit.record('majority_protected_kept', { proposal: pid });
                    }
                }
                audit.record('phase2_selected', { selected: selected.map((c) => c.proposalId), K_eff });
                emit(`selected: ${selected.map((c) => c.proposalId).join(',')}`);
                emitCheckpointFor('phase2');
            }
            // ---- Phase 3：去重合并 ----
            if (!completed('phase3')) {
                setPhasePending('phase3');
                emit('phase 3/6: dedup & merge');
                const embedding = opts.embedding ?? new NullEmbeddingProvider();
                const embSpec = embedding.describe();
                audit.record('embedding_spec', { name: embedding.name, ...embSpec });
                directions = [];
                // 完整候选目录：含仅用于异议的初投落选项；精修仍只遍历 directions。
                candidateCatalog = [];
                // proposal_id → direction_id 映射（Phase 3 块内填充，Phase 4/5 复用；dirOf 已提升至顶层）
                dirIndex = new Map();
                grayPairsUsed = 0;
                {
                    const selectedIds = selected.map((c) => c.proposalId);
                    const clusters = []; // proposal_id 簇
                    const decided = new Map(); // pairKey -> verdict 缓存
                    const pairKey = (a, b) => [a, b].sort().join('|');
                    // embedding 提名（含长度策略校验，R-16）：对全部候选编码，
                    // 补位候选同样需要相似度（R-17），故一次编码整个候选池
                    const poolIds = ranked.map((c) => c.proposalId);
                    let sims = new Map();
                    const vectors = await embedding.embed(poolIds.map((pid) => proposalById.get(pid).data.proposal));
                    // No vector model (CLI/MCP never inject one). A pool of at most
                    // three proposals, with at least two shortlisted, is one decider
                    // batch — the same gray call, not a second one. A single shortlist
                    // entry has no pair. Larger pools stay unmerged.
                    let deciderBatch = false;
                    if (vectors === null || embSpec.model === '') {
                        deciderBatch = !c2.dedup_strict && poolIds.length >= 2 && poolIds.length <= 3 && selectedIds.length >= 2;
                        audit.record('dedup_no_embedding', {
                            reason: vectors === null ? 'embed failed' : 'model not configured',
                            candidates: poolIds.length,
                            decider_batch: deciderBatch,
                        });
                        if (c2.dedup_strict) {
                            emit('dedup: embedding unavailable, strict mode');
                            phases.push({ phase: 'phase3', status: 'failed', detail: 'embedding unavailable in strict mode' });
                            return blocked('provider_failure', 'Embedding unavailable (dedup_strict=true).');
                        }
                        emit(deciderBatch
                            ? `dedup: no embedding, ${poolIds.length} candidates; decider judges all pairs once`
                            : 'dedup: embedding unavailable, conservative no-merge');
                    }
                    else {
                        // 长度策略：超长按固定策略处理并记录（R-16）
                        const effLen = (t) => {
                            if (embSpec.maxInputChars > 0 && t.length > embSpec.maxInputChars) {
                                if (embSpec.truncation === 'none')
                                    return -1; // 无法完成 → 该对不合并
                                audit.record('embedding_truncated', {
                                    chars: t.length, max: embSpec.maxInputChars, policy: embSpec.truncation,
                                });
                            }
                            return t.length;
                        };
                        const okLen = poolIds.every((pid) => effLen(proposalById.get(pid).data.proposal) >= 0);
                        if (okLen) {
                            for (let i = 0; i < poolIds.length; i++) {
                                for (let j = i + 1; j < poolIds.length; j++) {
                                    sims.set(pairKey(poolIds[i], poolIds[j]), cosineSim(vectors[i], vectors[j]));
                                }
                            }
                        }
                        else {
                            audit.record('dedup_no_merge', { reason: 'length policy cannot complete' });
                            sims = new Map();
                        }
                    }
                    const blockerKeysOf = (pid) => {
                        const env = proposalById.get(pid);
                        return new Set(env.risks.filter((r) => r.severity === 'blocker').map((r) => r.risk_key));
                    };
                    const grayPairs = [];
                    const queuedForDecider = new Set();
                    if (deciderBatch) {
                        for (let i = 0; i < poolIds.length; i++) {
                            for (let j = i + 1; j < poolIds.length; j++) {
                                grayPairs.push([poolIds[i], poolIds[j]]);
                                queuedForDecider.add(pairKey(poolIds[i], poolIds[j]));
                            }
                        }
                        audit.record('dedup_decider_batch', { candidates: poolIds.length, pairs: grayPairs.length });
                    }
                    const tryMerge = async (a, b) => {
                        const key = pairKey(a, b);
                        if (decided.has(key))
                            return decided.get(key) === 'same';
                        if (queuedForDecider.has(key))
                            return false; // one batch, judged in runGrayZone
                        const sim = sims.get(key) ?? 0;
                        if (sims.size > 0 && sim >= c2.dedup_tau_auto) {
                            const envA = proposalById.get(a);
                            const envB = proposalById.get(b);
                            const chk = structuralEquivalent(envA.data, envB.data, blockerKeysOf(a), blockerKeysOf(b));
                            const same = chk.equivalent;
                            decided.set(key, same ? 'same' : 'different');
                            audit.record('dedup_auto', { pair: key, sim: +sim.toFixed(4), verdict: same ? 'same' : 'different', problems: chk.problems });
                            return same;
                        }
                        if (sims.size > 0 && sim >= c2.dedup_tau_low) {
                            grayPairs.push([a, b]);
                            return false; // 待灰区裁决
                        }
                        decided.set(key, 'different');
                        return false;
                    };
                    // 增量去重流程（R-17：初选与补位共用）
                    const processCandidate = async (pid) => {
                        for (const cluster of clusters) {
                            // 须与簇内全部成员通过等价检查（禁桥接）
                            let okAll = true;
                            for (const member of cluster) {
                                if (!(await tryMerge(pid, member))) {
                                    okAll = false;
                                    break;
                                }
                            }
                            if (okAll) {
                                cluster.push(pid);
                                audit.record('dedup_joined', { proposal: pid, cluster: [...cluster] });
                                return;
                            }
                        }
                        clusters.push([pid]);
                        audit.record('dedup_new_cluster', { proposal: pid });
                    };
                    for (const pid of selectedIds) {
                        await processCandidate(pid);
                    }
                    // 灰区批量裁决（计入 max_pairs 上限；R-16 完整结构材料）
                    const runGrayZone = async () => {
                        if (grayPairs.length === 0)
                            return;
                        // R-17：累计检查 max_pairs（不只看当前批），超限保守不合并
                        if (grayPairsUsed + grayPairs.length > c2.max_pairs) {
                            audit.record('dedup_gray_over_cap', { pairs: grayPairs.length, used: grayPairsUsed, max_pairs: c2.max_pairs });
                            emit(`dedup: gray pairs cumulative ${grayPairsUsed + grayPairs.length} exceed max_pairs ${c2.max_pairs}, conservative no-merge`);
                            for (const [a, b] of grayPairs)
                                decided.set(pairKey(a, b), 'uncertain');
                            grayPairs.length = 0;
                            return;
                        }
                        grayPairsUsed += grayPairs.length;
                        const mats = grayPairs.map(([a, b], i) => {
                            const envA = proposalById.get(a);
                            const envB = proposalById.get(b);
                            const side = (env) => ({
                                directionId: env.proposal_id,
                                goal: env.data.goal,
                                constraints: env.data.constraints,
                                keyActions: env.data.key_actions,
                                numericConditions: env.data.numeric_conditions,
                                blockers: env.risks.filter((r) => r.severity === 'blocker').map((r) => r.text),
                                text: env.data.proposal, // 全文，无静默截断（R-16）
                            });
                            return { pairId: `pair-${i + 1}`, a: side(envA), b: side(envB) };
                        });
                        const sentIds = new Set(mats.map((m) => m.pairId));
                        const text = await call('gray', deciderId, deciderProvider, GRAY_ZONE_PROMPT(mats), 'role:phase3:gray');
                        const raw = parseJsonBlock(text, ctx, 'phase3:gray');
                        const verdicts = raw?.verdicts ?? {};
                        const diffs = raw?.diff_fields ?? {};
                        for (const m of mats) {
                            const v = verdicts[m.pairId];
                            const key = pairKey(m.a.directionId, m.b.directionId);
                            // R-16：校验判定结构、pair 归属
                            if (v !== 'same' && v !== 'different' && v !== 'uncertain') {
                                ctx.parseErrors.push(`phase3:gray: pair ${m.pairId} verdict invalid (${String(v).slice(0, 40)}), treated as uncertain`);
                                decided.set(key, 'uncertain');
                            }
                            else if (!sentIds.has(m.pairId)) {
                                ctx.parseErrors.push(`phase3:gray: unknown pair ${m.pairId} ignored`);
                            }
                            else {
                                decided.set(key, v);
                            }
                            const df = diffs[m.pairId];
                            audit.record('dedup_gray', {
                                pair: key, verdict: decided.get(key),
                                diff_fields: Array.isArray(df) ? df : [],
                            });
                        }
                        grayPairs.length = 0;
                        // 灰区 same 的对：按簇规则重跑归属（仅 decided='same' 且通过全成员检查的合并）
                        const flat = clusters.flat();
                        clusters.length = 0;
                        for (const pid of flat) {
                            let placed = false;
                            for (const cluster of clusters) {
                                const okAll = cluster.length > 0 && cluster.every((member) => decided.get(pairKey(pid, member)) === 'same');
                                if (okAll) {
                                    cluster.push(pid);
                                    placed = true;
                                    break;
                                }
                            }
                            if (!placed)
                                clusters.push([pid]);
                        }
                    };
                    await runGrayZone();
                    const buildDirection = (members, dissentOnly = false) => {
                        const direction_id = `d-${String(candidateCatalog.length + 1).padStart(2, '0')}`;
                        const scored = members.map((pid) => {
                            const c = ranked.find((x) => x.proposalId === pid);
                            return { proposalId: pid, top1: c.top1, score: c.score };
                        });
                        const representative = selectRepresentative(scored);
                        const repAuthor = proposalById.get(representative).author;
                        const coAuthors = [...new Set(members.filter((m) => m !== representative).map((m) => proposalById.get(m).author))];
                        for (const m of members)
                            dirIndex.set(m, direction_id);
                        const d = {
                            direction_id,
                            members: [...members],
                            representative,
                            merged_from: members.filter((m) => m !== representative),
                            co_authors: coAuthors,
                            authorSet: new Set([repAuthor, ...coAuthors]),
                            top1: 0,
                            score: 0,
                        };
                        candidateCatalog.push(d);
                        if (!dissentOnly)
                            directions.push(d);
                        audit.record(dissentOnly ? 'dissent_direction_built' : 'direction_built', {
                            direction_id, members, representative, merged_from: d.merged_from, co_authors: coAuthors, dissent_only: dissentOnly,
                        });
                        return d;
                    };
                    // 补位（R-17）：与初选共用增量去重流程；方向统一在聚类完成后构建，
                    // 保证补位成员同步进 Direction.members/dirIndex/co_authors/authorSet。
                    // 补位不触发新的灰区批次：新增的不确定对保守记为 uncertain（不合并），
                    // 避免灰区调用超预算；等价（已判定 same）的补位仍可并入簇。
                    {
                        const placed = new Set(clusters.flat());
                        for (const c of ranked) {
                            if (clusters.length >= K_eff)
                                break;
                            if (placed.has(c.proposalId))
                                continue;
                            const before = clusters.length;
                            const grayBefore = grayPairs.length;
                            await processCandidate(c.proposalId);
                            placed.add(c.proposalId);
                            if (grayPairs.length > grayBefore) {
                                // 新增不确定对 → 保守不合并（不消耗灰区批次）
                                for (const [a, b] of grayPairs.splice(grayBefore)) {
                                    decided.set(pairKey(a, b), 'uncertain');
                                }
                                audit.record('backfill_gray_conservative', { proposal: c.proposalId });
                            }
                            if (clusters.length > before) {
                                audit.record('backfill', { proposal: c.proposalId, new_cluster: true });
                            }
                            else {
                                // 并入已有簇 → 继续向后补位
                                const hostCluster = clusters.find((cl) => cl.includes(c.proposalId));
                                audit.record('backfill_merged', { proposal: c.proposalId, cluster_size: hostCluster?.length ?? 0 });
                            }
                        }
                    }
                    // R-17：聚类全部完成后统一构建方向（成员/代表/作者集合/映射原子一致）
                    for (const cluster of clusters)
                        buildDirection(cluster);
                    // 映射一旦固定，所有计分、filtered、证据与 required 均使用同一目录。
                    for (const c of ranked) {
                        if (!dirIndex.has(c.proposalId))
                            buildDirection([c.proposalId], true);
                    }
                    // top1/score 按合并后重算（主分映射一次，次分取 max）
                    const agg = aggregateBallots(validBallots, dirOf);
                    for (const d of candidateCatalog) {
                        const s = agg.get(d.direction_id);
                        d.top1 = s?.top1 ?? 0;
                        d.score = s?.score ?? 0;
                    }
                    directions.sort((a, b) => b.top1 - a.top1 || b.score - a.score);
                }
                phases.push({ phase: 'phase3', status: 'ok', detail: `${directions.length} directions (gray pairs: ${grayPairsUsed})` });
                const M = directions.length;
                if (M === 0) {
                    return blocked('no_candidates', 'No directions survived Phase 3.');
                }
                rebuildDirectionIndex();
                // 初投超级多数方向（R-07 推翻检查用；合并后 top1 口径）
                phase2Supermajority = directions.find((d) => 3 * d.top1 >= 2 * W_E)?.direction_id ?? null;
                if (phase2Supermajority)
                    audit.record('phase2_supermajority', { direction: phase2Supermajority });
                emitCheckpointFor('phase3');
            }
            // ---- Phase 4：定向精修 ----
            if (!completed('phase4')) {
                setPhasePending('phase4');
                emit(`phase 4/6: refine ${directions.length} direction(s)`);
                refined = new Map();
                directionBlocked = new Set();
                for (const d of directions) {
                    const repEnv = proposalById.get(d.representative);
                    const providerOf = (id) => available.get(id);
                    // 主张者：原作者；候补：给它 top-1 票中分数最高者；再无则 host 指定合资格非作者
                    let advocateId = repEnv.author;
                    if (!providerOf(advocateId)) {
                        // 主张者角色候补：仍只发一次 advocate 调用，不额外计费（R-13 的 substitute 类只计实际候补调用）
                        const scorers = validBallots
                            .filter((b) => b.rankedIds[0] && dirOf(b.rankedIds[0]) === d.direction_id)
                            .sort((a, b) => (b.scoresById[d.representative] ?? 0) - (a.scoresById[d.representative] ?? 0));
                        const cand = scorers.find((b) => providerOf(b.voter) && b.voter !== advocateId);
                        if (cand) {
                            advocateId = cand.voter;
                            audit.record('advocate_substitute', { direction: d.direction_id, advocate: advocateId });
                        }
                        else {
                            const fallback = E.find((id) => providerOf(id) && id !== advocateId);
                            if (!fallback) {
                                directionBlocked.add(d.direction_id);
                                audit.record('direction_blocked', { direction: d.direction_id, reason: 'no_advocate' });
                                continue;
                            }
                            advocateId = fallback;
                            audit.record('advocate_host_designated', { direction: d.direction_id, advocate: advocateId });
                        }
                    }
                    const advocateProvider = providerOf(advocateId);
                    // 批评者（R-22 选择；排除完整作者集合）
                    const { criticId, independent } = selectCritic(d, E, available, validBallots, dirOf, new Set([advocateId]));
                    let peerReview = 'ok';
                    if (!criticId && c2.require_peer_review) {
                        directionBlocked.add(d.direction_id);
                        audit.record('direction_blocked', { direction: d.direction_id, reason: 'no_critic_required' });
                        continue;
                    }
                    if (!criticId)
                        peerReview = 'skipped_unavailable';
                    // 有界候补顺序：首选批评者 + 其余 eligible（R-10）
                    const criticOrder = [];
                    if (criticId) {
                        criticOrder.push(criticId);
                        const seen = new Set([criticId, advocateId, ...d.authorSet]);
                        for (const id of E) {
                            if (available.has(id) && !seen.has(id))
                                criticOrder.push(id);
                        }
                    }
                    const riskText = (list) => list.map((r) => `- ${r.source_risk_id} [${r.severity}/${r.status}]: ${r.text}`).join('\n') || '(无)';
                    let previousActions;
                    for (let round = 1; round <= R; round++) {
                        // 主张者草案（统一 risk_handling schema，R-08）
                        const draftText = await call('advocate', advocateId, advocateProvider, ADVOCATE_PROMPT(topic, repEnv.data.direction, repEnv.data.proposal + (previousActions ? `\n当前行动草案：\n${JSON.stringify(previousActions)}` : ''), riskText(dirRisks(d))), `role:phase4:${d.direction_id}:advocate`);
                        const draftRaw = parseJsonBlock(draftText, ctx, `phase4:${d.direction_id}:advocate`);
                        const draftActions = draftRaw ? validateActionItems(draftRaw.action_items, riskIds(), `phase4:${d.direction_id}:advocate`, ctx) : null;
                        if (!draftRaw || !draftActions) {
                            ctx.parseErrors.push(`phase4:${d.direction_id}: invalid advocate draft`);
                            directionBlocked.add(d.direction_id);
                            audit.record('direction_blocked', { direction: d.direction_id, reason: 'invalid_draft' });
                            break;
                        }
                        if (previousActions) {
                            replaceRiskDraft(dirRisks(d), previousActions, draftActions, `phase4:${d.direction_id}:advocate`, ctx);
                        }
                        applyRiskHandling(draftRaw.risk_handling, dirRisks(d), draftActions, advocateId, `phase4:${d.direction_id}:advocate`, ctx);
                        registerNewRisks(draftRaw.new_risks, risks, d.direction_id, advocateId, `phase4:${d.direction_id}:advocate`, ctx);
                        // 批评者审查（R-10：区分"选到角色"与"完成审查"；有界候补）
                        let review = null;
                        let reviewCriticId = null;
                        // R-08：草案版本绑定 —— 审查结论只对该版本草案有效
                        const draftHash = actionDraftHash(draftActions);
                        const reviewScope = dirRisks(d);
                        if (criticOrder.length > 0) {
                            // R-13：首选批评者走 critic 类；候补走独立 substitute 类（不挤占正常额度，不双重计数）；
                            // 每审查最多 MAX_CRITIC_ATTEMPTS 次尝试（有界）
                            const attempts = criticOrder.slice(0, MAX_CRITIC_ATTEMPTS);
                            let attempt = 0;
                            for (const cid of attempts) {
                                const cp = providerOf(cid);
                                if (!cp)
                                    continue;
                                const cls = attempt === 0 ? 'critic' : 'substitute';
                                attempt++;
                                const reviewText = await call(cls, cid, cp, CRITIC_PROMPT(topic, repEnv.data.direction, draftActions.map((a) => `- ${formatActionItem(a)}`).join('\n'), riskTextFull(reviewScope, draftActions, draftHash), cid !== criticId || independent, criticBlockerIds(reviewScope)), `role:phase4:${d.direction_id}:critic`);
                                const parsed = parseJsonBlock(reviewText, ctx, `phase4:${d.direction_id}:critic`);
                                // R-10：严格校验（verdict 必填；{"new_risks":[]} 这类不完整 JSON 不算完成审查）
                                const valid = validateCriticOutput(parsed, reviewScope, `phase4:${d.direction_id}:critic`, ctx);
                                if (valid) {
                                    review = valid;
                                    reviewCriticId = cid;
                                    recordRiskReview(`phase4:${d.direction_id}:critic`, cid, draftActions, reviewScope, ctx);
                                    if (attempt > 1)
                                        audit.record('critic_substituted', { direction: d.direction_id, critic: cid, attempts: attempt });
                                    break;
                                }
                                ctx.parseErrors.push(`phase4:${d.direction_id}: critic ${cid} review invalid, trying substitute`);
                            }
                        }
                        if (criticOrder.length > 0 && !review) {
                            // R-10：没有成功审查
                            peerReview = 'failed';
                            audit.record('peer_review_failed', { direction: d.direction_id, tried: criticOrder });
                            if (c2.require_peer_review) {
                                directionBlocked.add(d.direction_id);
                                audit.record('direction_blocked', { direction: d.direction_id, reason: 'peer_review_failed_required' });
                                break;
                            }
                            emit(`direction ${d.direction_id}: peer review failed (recorded), continuing degraded`);
                        }
                        if (criticOrder.length === 0)
                            peerReview = 'skipped_unavailable';
                        // 风险判定（R-08/R-09）：先登记新增，再逐项验证
                        const blocking = new Set();
                        if (review && reviewCriticId) {
                            const newBlockerIds = registerNewRisks(review.new_risks, risks, d.direction_id, reviewCriticId, `phase4:${d.direction_id}:critic`, ctx);
                            for (const id of newBlockerIds) {
                                const rec = risks.find((r) => r.source_risk_id === id);
                                if (rec?.severity === 'blocker')
                                    blocking.add(id);
                            }
                            const claimed = new Set(review.blocking_unresolved ?? []);
                            for (const r of dirRisks(d).filter((x) => x.severity === 'blocker' && x.status === 'open')) {
                                if (claimed.has(r.source_risk_id)) {
                                    blocking.add(r.source_risk_id); // 批评者明确未解决 → 保持 open
                                    continue;
                                }
                                if (!(review.verdict === 'pass' && mitigateReviewedRisk(r, draftActions, reviewCriticId, 'critic', ctx))) {
                                    blocking.add(r.source_risk_id); // 无 handling 或非 pass → 仍未解决
                                }
                            }
                        }
                        else {
                            // 无成功审查：既有 open blocker 视为未解决（保守）
                            for (const r of dirRisks(d).filter((x) => x.severity === 'blocker' && x.status === 'open')) {
                                blocking.add(r.source_risk_id);
                            }
                        }
                        // 至多一次修正（R-08/R-09：修正与复核同一 risk schema；复核解析 new_risks）
                        if (blocking.size > 0) {
                            emit(`direction ${d.direction_id}: ${blocking.size} blocking risk(s), one fix round`);
                            const fixText = await call('fix4', advocateId, advocateProvider, FIX_PROMPT(topic, repEnv.data.direction, riskText(dirRisks(d).filter((r) => blocking.has(r.source_risk_id))), `${repEnv.data.proposal}\n${JSON.stringify(draftActions)}`), `role:phase4:${d.direction_id}:fix`);
                            const fixRaw = parseJsonBlock(fixText, ctx, `phase4:${d.direction_id}:fix`);
                            const fixActions = fixRaw ? validateActionItems(fixRaw.action_items, riskIds(), `phase4:${d.direction_id}:fix`, ctx) : null;
                            if (!fixRaw || !fixActions) {
                                ctx.parseErrors.push(`phase4:${d.direction_id}: invalid fix draft`);
                                directionBlocked.add(d.direction_id);
                                audit.record('direction_blocked', { direction: d.direction_id, reason: 'invalid_fix' });
                                break;
                            }
                            replaceRiskDraft(dirRisks(d), draftActions, fixActions, `phase4:${d.direction_id}:fix`, ctx);
                            draftActions.length = 0;
                            draftActions.push(...fixActions);
                            applyRiskHandling(fixRaw.risk_handling, dirRisks(d), fixActions, advocateId, `phase4:${d.direction_id}:fix`, ctx);
                            registerNewRisks(fixRaw.new_risks, risks, d.direction_id, advocateId, `phase4:${d.direction_id}:fix`, ctx);
                            // 批评者有界复核（非主张者本人；完整风险解析，R-09）
                            // R-08：复核针对修正后的新草案版本，批评者看到完整 handling 证据
                            const fixDraftHash = actionDraftHash(draftActions);
                            const fixReviewScope = dirRisks(d);
                            let re = null;
                            let reCritic = null;
                            // R-13：复核同样首选走 fixReview4 类，候补走 substitute 类；有界
                            const reAttempts = criticOrder.slice(0, MAX_CRITIC_ATTEMPTS);
                            let reAttempt = 0;
                            for (const cid of reAttempts) {
                                const cp = providerOf(cid);
                                if (!cp)
                                    continue;
                                const reCls = reAttempt === 0 ? 'fixReview4' : 'substitute';
                                reAttempt++;
                                const reText = await call(reCls, cid, cp, CRITIC_PROMPT(topic, repEnv.data.direction, draftActions.map((a) => `- ${formatActionItem(a, false)}`).join('\n'), riskTextFull(fixReviewScope, draftActions, fixDraftHash), cid !== criticId || independent, criticBlockerIds(fixReviewScope)), `role:phase4:${d.direction_id}:fixReview`);
                                const parsed = parseJsonBlock(reText, ctx, `phase4:${d.direction_id}:fixReview`);
                                // R-10：复核同样严格校验，不完整 JSON 不算完成
                                const valid = validateCriticOutput(parsed, fixReviewScope, `phase4:${d.direction_id}:fixReview`, ctx);
                                if (valid) {
                                    re = valid;
                                    reCritic = cid;
                                    recordRiskReview(`phase4:${d.direction_id}:fixReview`, cid, draftActions, fixReviewScope, ctx);
                                    break;
                                }
                                ctx.parseErrors.push(`phase4:${d.direction_id}: fixReview critic ${cid} invalid`);
                            }
                            if (!re || !reCritic) {
                                directionBlocked.add(d.direction_id);
                                audit.record('direction_blocked', { direction: d.direction_id, reason: 'fix_review_failed' });
                                break;
                            }
                            // R-09：先登记复核新增风险
                            const reNewBlockers = registerNewRisks(re.new_risks, risks, d.direction_id, reCritic, `phase4:${d.direction_id}:fixReview`, ctx)
                                .filter((id) => risks.find((r) => r.source_risk_id === id)?.severity === 'blocker');
                            const still = new Set();
                            const reClaimed = new Set(re.blocking_unresolved ?? []);
                            // 换稿后先前 mitigated 的项可能重新 open；修正新增的风险也须纳入。
                            for (const id of dirRisks(d).filter((r) => r.severity === 'blocker' && r.status === 'open').map((r) => r.source_risk_id)) {
                                const rec = risks.find((r) => r.source_risk_id === id);
                                if (!rec || rec.status !== 'open')
                                    continue;
                                if (reClaimed.has(id)) {
                                    still.add(id); // R-09：blocking_unresolved 中的项目不得关闭
                                    continue;
                                }
                                if (!(re.verdict === 'pass' && mitigateReviewedRisk(rec, draftActions, reCritic, 'fixReview', ctx))) {
                                    still.add(id); // 矛盾/未明确解决 → 保守视为未解决
                                    if (re.verdict === 'pass') {
                                        ctx.parseErrors.push(`phase4:${d.direction_id}: fixReview pass but blocker ${id} has no handling; kept open`);
                                    }
                                }
                            }
                            for (const id of reNewBlockers)
                                still.add(id);
                            if (still.size > 0) {
                                await disposeOpenBlockers(d, draftActions, dirRisks(d), new Set(), `role:phase4:${d.direction_id}:riskDisposition`);
                                for (const id of still) {
                                    if (risks.find((r) => r.source_risk_id === id)?.status !== 'open')
                                        still.delete(id);
                                }
                            }
                            if (still.size > 0) {
                                if (round < R) {
                                    previousActions = structuredClone(draftActions);
                                    continue;
                                }
                                // All configured rounds exhausted with unresolved blockers.
                                directionBlocked.add(d.direction_id);
                                audit.record('direction_blocked', { direction: d.direction_id, reason: 'unresolved_after_fix', blockers: [...still] });
                                emit(`direction ${d.direction_id} blocked: unresolved blockers after fix`);
                            }
                            else {
                                refined.set(d.direction_id, { actions: draftActions, conclusion: repEnv.data.direction, peerReview });
                            }
                        }
                        else {
                            refined.set(d.direction_id, { actions: draftActions, conclusion: repEnv.data.direction, peerReview });
                        }
                        break; // Converged, or no repair rounds remain.
                    }
                }
                viable = directions.filter((d) => !directionBlocked.has(d.direction_id));
                phases.push({
                    phase: 'phase4',
                    status: viable.length === directions.length ? 'ok' : viable.length > 0 ? 'partial' : 'failed',
                    detail: `${viable.length}/${directions.length} directions viable`,
                });
                audit.record('phase4_viable', {
                    viable: viable.map((d) => d.direction_id),
                    blocked: [...directionBlocked],
                    peer_reviews: viable.map((d) => ({ direction: d.direction_id, peer_review: refined.get(d.direction_id)?.peerReview ?? 'n/a' })),
                });
                if (viable.length === 0) {
                    return blocked('no_candidates', 'All directions blocked in Phase 4 (unresolved blocking risks).', 'no_actionable_issues');
                }
                emitCheckpointFor('phase4');
            }
            // ---- Phase 5：收敛判定 ----
            if (!completed('phase5')) {
                setPhasePending('phase5');
                emit('phase 5/6: convergence');
                mergedIds = new Set();
                for (const d of directions)
                    for (const m of d.merged_from)
                        mergedIds.add(m);
                // FinalPackage is the outer finalPkg's shape (declared at the top);
                // assembledBy / selectedRiskDecisions / selectionRiskScope stay
                // phase-5-local: no later phase reads them.
                let assembledBy;
                let selectedRiskDecisions;
                const selectionRiskScope = new Set();
                // 异议证据表（R-04/R-05/R-06）：选择前提供完整潜在异议证据（去标识）。
                // R-06：filtered 方向 top1 取方向聚合值（Phase 3 在固定 proposal→direction 映射上
                // 一次算出，存于 d.top1），禁止从成员 proposal 票数拼装。
                // R-04：证据超集 = 全部 viable + 所有可能达线的 filtered（阈值按最低可能胜者
                // 0.7×minViableTop1 计算），保证 decider 选任一胜者后，host 算出的 required
                // 集合都有证据可用；不要求模型猜测未提供的引用。
                const viableIds = new Set(viable.map((d) => d.direction_id));
                const filteredDirs = candidateCatalog.filter((d) => !viableIds.has(d.direction_id));
                const filteredTop1Pre = new Map(filteredDirs.map((d) => [d.direction_id, d.top1]));
                // 证据用真实 Direction 对象（成员/作者集合完整）
                const { table: evidenceTable } = buildEvidenceTable(candidateCatalog, validBallots, proposalById, risks, dirOf);
                const evidenceVoter = (e) => e.voter;
                // 证据表仍保留本人 ballot_reason（校验继续拒绝自引）。展示时去掉：
                // 匿名 [Vk] 不标明哪条是 decider 自己的发言，引用后整项 dissent 会被丢掉。
                const evidenceTextFor = (did) => {
                    const entries = [...evidenceTable.values()].filter((e) => e.direction_id === did);
                    let shown = entries.filter((e) => !(e.kind === 'ballot_reason' && evidenceVoter(e) === deciderId));
                    if (shown.length === 0) {
                        // 去掉本人理由后没有剩余条目：与无投票理由相同，回退 goal/key_actions。
                        shown = entries.filter((e) => e.kind === 'proposal_field');
                    }
                    const out = [];
                    for (const e of shown) {
                        const who = e.voter_anon ? `[${e.voter_anon}] ` : '';
                        out.push(`${e.ref} ${who}${e.text}`);
                    }
                    return out.join('\n') || '（无证据条目）';
                };
                // R-04：潜在受保护异议超集（按最低可能阈值），prompt 中说明两条回应规则，
                // host 在选择后按实际胜者票数精确计算 required 并校验覆盖
                const minViableTop1 = Math.min(...viable.map((d) => d.top1));
                const filteredSuperset = filteredDirs
                    .filter((d) => d.top1 >= 0.7 * minViableTop1)
                    .map((d) => ({ id: d.direction_id, top1: d.top1 }));
                if (viable.length === 1) {
                    // M=1：跳过竞争，不跳过组装 —— host 组装（R2-02）
                    const d = viable[0];
                    const r = refined.get(d.direction_id);
                    selectedDirectionId = d.direction_id;
                    decisionRationale = '唯一候选，免竞争';
                    assembledBy = 'host';
                    finalPkg = { conclusion: r.conclusion, actions: r.actions, confidence: 'high' };
                    audit.record('phase5_host_assembled', { direction: d.direction_id });
                    emit('phase 5: single direction, host-assembled package');
                }
                else {
                    // R-04：证据覆盖全部 viable + 潜在受保护异议超集（filteredSuperset）
                    const evidenceDidSet = new Set([
                        ...viable.map((d) => d.direction_id),
                        ...filteredSuperset.map((f) => f.id),
                    ]);
                    const dissentEvidence = [...evidenceDidSet]
                        .map((did) => `=== 方向 ${did} 的异议证据 ===\n${evidenceTextFor(did)}`)
                        .join('\n\n') || '(无异议证据)';
                    for (const e of evidenceTable.values()) {
                        if (e.kind === 'risk' && e.field && evidenceDidSet.has(e.direction_id))
                            selectionRiskScope.add(e.field);
                    }
                    const text = await call('select', deciderId, deciderProvider, DECIDER_SELECT_PROMPT(topic, viable.map((d) => {
                        const r = refined.get(d.direction_id);
                        return {
                            id: d.direction_id,
                            direction: r.conclusion,
                            actions: r.actions.map((a) => `- ${formatActionItem(a)}`).join('\n'),
                            top1: d.top1,
                            score: d.score,
                        };
                    }), dissentEvidence, filteredSuperset), 'role:phase5:decider');
                    // A missing reply is a call failure. Text that is not a JSON block
                    // is a validation failure, not a quorum or provider outage.
                    if (text === null) {
                        phases.push({ phase: 'phase5', status: 'failed', detail: 'decider call failed' });
                        return blocked('provider_failure', 'Decider call failed in Phase 5.');
                    }
                    const raw = parseJsonBlock(text, ctx, 'phase5:decider');
                    if (!raw) {
                        phases.push({ phase: 'phase5', status: 'failed', detail: 'decider output unparseable' });
                        return blocked('validation_failed', 'Decider output unparseable in Phase 5.');
                    }
                    if (raw.undecidable) {
                        phases.push({ phase: 'phase5', status: 'failed', detail: 'decider undecidable' });
                        audit.record('decider_undecidable', { reason: String(raw.undecidable_reason ?? '').slice(0, 300) });
                        return deadlock(`decider 明确无法裁决：${String(raw.undecidable_reason ?? '').slice(0, 300)}`);
                    }
                    const selId = raw.selected_direction_id;
                    if (typeof selId !== 'string' || !viable.some((d) => d.direction_id === selId)) {
                        phases.push({ phase: 'phase5', status: 'failed', detail: 'decider selected unknown direction' });
                        return blocked('validation_failed', 'Decider selected an unknown direction.');
                    }
                    selectedDirectionId = selId;
                    const finalRejected = viable.filter((d) => d.direction_id !== selId).map((d) => d.direction_id);
                    // Same as M=1: host copies the selected direction's refined package.
                    // The decider does not re-author actions, so prior critic evidence stays bound to this draft.
                    const chosen = refined.get(selId);
                    finalPkg = { conclusion: chosen.conclusion, actions: chosen.actions, confidence: 'high' };
                    assembledBy = 'host';
                    audit.record('phase5_host_assembled', { direction: selId, candidates: viable.length });
                    decisionRationale = String(raw.decision_rationale ?? '');
                    // R-07：rationale ≥50 字由 host 硬校验（不能只写 prompt）
                    if (decisionRationale.length < 50) {
                        phases.push({ phase: 'phase5', status: 'failed', detail: 'decision_rationale < 50 chars' });
                        return blocked('validation_failed', `decision_rationale must be ≥50 chars (§5 Phase 5), got ${decisionRationale.length}.`);
                    }
                    // R-07：推翻初投超级多数 → 必须有初投不可见的新阻断风险证据
                    if (phase2Supermajority && phase2Supermajority !== selId) {
                        const newBlockers = risks.filter((r) => r.severity === 'blocker' && !proposalIds.has(r.origin) && r.origin !== 'confirmation');
                        const cited = newBlockers.filter((r) => decisionRationale.includes(r.source_risk_id) || decisionRationale.includes(r.text.slice(0, 40)));
                        audit.record('supermajority_overturn', {
                            overturned: phase2Supermajority, selected: selId,
                            new_blockers: newBlockers.map((r) => r.source_risk_id),
                            cited: cited.map((r) => r.source_risk_id),
                        });
                        if (cited.length === 0) {
                            phases.push({ phase: 'phase5', status: 'failed', detail: 'supermajority overturn without new blocker evidence' });
                            return blocked('validation_failed', `推翻初投超级多数方向 ${phase2Supermajority} 须有精修暴露的新阻断风险书面证据（§5 Phase 5），未找到。`);
                        }
                    }
                    // 先完成选包与异议校验，再按当前草案版本应用书面风险决定。
                    selectedRiskDecisions = raw.risk_decisions;
                    // R-06：选定后按最终胜者 top1 与统一 direction 映射生成 required 集合
                    // （filteredTop1Pre 已是方向聚合值，直接复用，不再从 ranked 拼装）
                    const winnerTop1 = dirById.get(selId).top1;
                    const need = requiredDissentIds({ filteredTop1: filteredTop1Pre, winnerTop1, finalRejected, mergedIds });
                    audit.record('required_dissent_ids', { winner: selId, winnerTop1, required: need });
                    // R-04/R-05：dissent 覆盖 + 引用校验
                    dissentItems = validateDissentRefs(raw.dissent ?? [], evidenceTable, deciderId, 'phase5:decider', ctx);
                    const got = new Set(dissentItems.map((d) => d.direction_id));
                    const missing = need.filter((id) => !got.has(id));
                    if (missing.length > 0) {
                        phases.push({ phase: 'phase5', status: 'failed', detail: `dissent missing: ${missing.join(',')}` });
                        return blocked('validation_failed', `Decider dissent missing required ids: ${missing.join(', ')} (§6).`);
                    }
                    audit.record('dissent_validated', { count: dissentItems.length, ids: dissentItems.map((d) => d.direction_id) });
                }
                phases.push({ phase: 'phase5', status: 'ok', detail: `selected ${selectedDirectionId} (assembled by ${assembledBy})` });
                // M=1：host 按证据表合成 dissent（R-05：真实引用与处置依据，非固定模板）
                if (viable.length === 1) {
                    const d = viable[0];
                    const need = requiredDissentIds({
                        filteredTop1: filteredTop1Pre,
                        winnerTop1: d.top1,
                        finalRejected: [],
                        mergedIds,
                    });
                    dissentItems = [];
                    for (const did of need) {
                        const entries = [...evidenceTable.values()].filter((e) => e.direction_id === did);
                        const reason = entries.find((e) => e.kind === 'ballot_reason');
                        const chosen = reason ?? entries.find((e) => e.kind === 'proposal_field');
                        if (!chosen) {
                            ctx.parseErrors.push(`phase5: M=1 dissent for ${did} has no evidence, skipped`);
                            continue;
                        }
                        const fd = dirById.get(did);
                        dissentItems.push({
                            direction_id: did,
                            strongest_argument_ref: chosen.ref,
                            rejected_because: `未入选：初投 top1=${fd?.top1 ?? 0}，${directionBlocked.has(did) ? '精修后不可执行' : '初投排名未入围'}；` +
                                `其${chosen.kind === 'ballot_reason' ? `最强投票理由（${chosen.voter_anon}）` : '目标（回退引用）'}：${chosen.text.slice(0, 200)}`,
                        });
                    }
                    audit.record('dissent_host_synthesized', { ids: dissentItems.map((x) => x.direction_id) });
                }
                // R-08/R-11：最终包变化使旧证据失效；缺少引用不能证明风险不适用。
                const selectedDir0 = dirById.get(selectedDirectionId);
                replaceRiskDraft(dirRisks(selectedDir0), refined.get(selectedDirectionId).actions, finalPkg.actions, 'phase5:assembly', ctx);
                const finalDraftHash = actionDraftHash(finalPkg.actions);
                for (const r of risks) {
                    if ((r.status === 'mitigated' && r.review_draft_hash !== finalDraftHash) ||
                        ((r.status === 'accepted' || r.status === 'rejected') && r.decision_draft_hash !== finalDraftHash)) {
                        transitionRisk(r, 'open', { actor: 'host', reason: 'phase5: prior risk decision does not cover final draft' }, ctx);
                        delete r.decided_by;
                        delete r.review_draft_hash;
                        delete r.decision_draft_hash;
                        delete r.decision_reason;
                        if (r.handling_draft_hash !== finalDraftHash) {
                            delete r.handling;
                            delete r.handling_draft_hash;
                            delete r.linked_actions;
                        }
                    }
                }
                const selectedOrigins = new Set([...selectedDir0.members, selectedDirectionId]);
                const referencedRiskIds = new Set(finalPkg.actions.flatMap((a) => a.risk_refs));
                const selectedRiskKeys = new Set(risks.filter((r) => selectedOrigins.has(r.origin)).map((r) => r.risk_key));
                const mayReject = new Set();
                for (const r of risks) {
                    if (r.status !== 'open')
                        continue;
                    if (selectedOrigins.has(r.origin))
                        continue;
                    if (r.origin.startsWith('confirmation') || r.origin.startsWith('revision'))
                        continue;
                    const isReferenced = referencedRiskIds.has(r.source_risk_id);
                    const sameAsSelected = selectedRiskKeys.has(r.risk_key);
                    if (isReferenced || sameAsSelected) {
                        audit.record('risk_applicable_kept', {
                            risk_id: r.source_risk_id,
                            reason: isReferenced ? 'referenced by final actions' : 'same risk_key as selected direction risk',
                        });
                        continue;
                    }
                    mayReject.add(r.source_risk_id); // 仅允许基于完整材料提交明确的不适用证据，默认仍 open。
                }
                applyRiskDecisions(selectedRiskDecisions, risks.filter((r) => selectionRiskScope.has(r.source_risk_id)), finalPkg.actions, deciderId, c2.risk_accept_authority === 'decider', mayReject, 'phase5:decider', ctx);
                await disposeOpenBlockers(selectedDir0, finalPkg.actions, risks, mayReject, 'role:phase5:riskDisposition');
                // ---- 最终包快照（R-14）：不可变、规范化；哈希对快照计算 ----
                // repProposal / buildSnapshot are hoisted (Phase 6 revisions rebuild
                // the snapshot too); here they just run against Phase 5's values.
                materialVersion = 1;
                snapshot = buildSnapshot();
                material_hash = materialHash(materialVersion, snapshot);
                audit.record('package_snapshot', {
                    version: materialVersion, material_hash,
                    snapshot_hash: sha256Hex(canonicalize(snapshot)).slice(0, 16),
                });
                emit(`package v${materialVersion}: ${material_hash}`);
                emitCheckpointFor('phase5');
            }
            // ---- Phase 6：最终确认 ----
            if (!completed('phase6')) {
                setPhasePending('phase6');
                confirmVotes = [];
                emit('phase 6/6: final confirmation');
                const selectedDir = dirById.get(selectedDirectionId);
                const authorSet = selectedDir.authorSet;
                confirmRound = 0;
                revotesUsed = 0; // 整场共享计数，不重置（§5 Phase 6）
                finalA = 0;
                respondents = 0;
                accepts = [];
                const renderPackageText = () => [
                    `结论：${finalPkg.conclusion}`,
                    '行动：',
                    ...finalPkg.actions.map((a) => `- ${formatActionItem(a)}`),
                    '关键约束：',
                    `- 目标：${repProposal().data.goal}`,
                    ...repProposal().data.constraints.map((c) => `- 约束：${c}`),
                    ...repProposal().data.numeric_conditions.map((c) => `- 数值条件：${c}`),
                    `版本：v${materialVersion} ${material_hash}`,
                ].join('\n');
                const renderRiskText = () => snapshot.risks
                    .map((r) => `- ${r.source_risk_id} [${r.severity}/${r.status}]: ${r.text}${r.handling ? `（处理：${r.handling}）` : ''}${r.decision_reason ? `（书面处置：${r.decision_reason}）` : ''}`)
                    .join('\n') || '(无相关风险)';
                const runConfirmation = async () => {
                    confirmRound++;
                    const results = await Promise.all(E.map(async (voter) => {
                        const provider = available.get(voter);
                        if (!provider)
                            return { voter, res: null };
                        const text = await call('confirm', voter, provider, CONFIRM_PROMPT(topic, renderPackageText(), material_hash, renderRiskText()), `phase6:${voter}:r${confirmRound}`, { timeoutMs: c2.confirm_window_ms });
                        if (text === null) {
                            // 超时/失败 = 缺席（非 accept 非 abstain）；迟到只入审计（meteredCall 已处理）
                            return { voter, res: null };
                        }
                        const raw = parseJsonBlock(text, ctx, `phase6:${voter}`);
                        if (!raw || !['accept', 'reject', 'abstain'].includes(raw.vote)) {
                            ctx.parseErrors.push(`phase6:${voter}: invalid confirmation`);
                            return { voter, res: null };
                        }
                        let valid = true;
                        const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
                        if ([...reason].length < 1 || [...reason].length > 100) {
                            ctx.parseErrors.push(`phase6:${voter}: reason must be 1–100 characters`);
                            valid = false;
                        }
                        if (raw.risk_refs !== undefined && !Array.isArray(raw.risk_refs)) {
                            ctx.parseErrors.push(`phase6:${voter}: risk_refs must be an array`);
                            valid = false;
                        }
                        if (Array.isArray(raw.risk_refs)) {
                            for (const rr of raw.risk_refs) {
                                if (typeof rr !== 'string' || !risks.some((r) => r.source_risk_id === rr)) {
                                    ctx.parseErrors.push(`phase6:${voter}: risk_refs references unknown risk "${String(rr).slice(0, 60)}"`);
                                    valid = false;
                                }
                            }
                        }
                        // Validate the entire risk payload before counting or registering anything.
                        const newRisks = validateNewRisks(raw.new_risks, `phase6:${voter}`, ctx);
                        if (!valid || !newRisks.valid)
                            return { voter, res: null };
                        // Gaps are an attached receipt, not the ballot: a malformed gap
                        // entry is audited but never invalidates the vote (v1 isolation).
                        const { gaps, block: gapsBlock } = parseInformationGaps(raw.information_gaps, raw.gaps_block_conclusion, (m) => ctx.parseErrors.push(`phase6:${voter}: ${m}`));
                        return {
                            voter,
                            res: {
                                vote: raw.vote,
                                reason,
                                risk_refs: raw.risk_refs,
                                new_risks: raw.new_risks,
                                gaps,
                                gapsBlock,
                            },
                        };
                    }));
                    const seen = new Set();
                    let A = 0;
                    let resp = 0;
                    const acc = [];
                    const newBlockers = [];
                    const voterGaps = [];
                    const votes = [];
                    for (const { voter, res } of results) {
                        // 确认记录 = (run_id, round, material_hash, voter)；同一轮同一人只计一次（R-19）
                        if (seen.has(voter) || !res)
                            continue;
                        seen.add(voter);
                        resp++;
                        voterGaps.push({ gaps: res.gaps, block: res.gapsBlock });
                        // accept + gaps_block_conclusion is an abstain: the ballot still
                        // responds, but it does not add to A.
                        const submitted = res.vote;
                        const vote = submitted === 'accept' && res.gapsBlock ? 'abstain' : submitted;
                        if (vote === 'accept') {
                            A++;
                            acc.push(voter);
                        }
                        const ballot = {
                            voter, vote, submitted_vote: submitted, reason: res.reason, gaps_block_conclusion: res.gapsBlock,
                        };
                        votes.push(ballot);
                        audit.record('confirmation_vote', {
                            run_id: runId, round: confirmRound, material_hash, voter,
                            vote, submitted_vote: submitted, reason: res.reason, gaps_block_conclusion: res.gapsBlock,
                        });
                        // R-15：新发现进独立台账，不改写计票中的载荷
                        const ids = registerNewRisks(res.new_risks, pendingRisks, `confirmation-r${confirmRound}`, voter, `phase6:${voter}`, ctx);
                        for (const id of ids) {
                            const rec = pendingRisks.find((r) => r.source_risk_id === id);
                            if (rec?.severity === 'blocker')
                                newBlockers.push(id);
                        }
                    }
                    // 本轮缺口汇总：跨投票人并集 + 去重 + 上限（重确认后前轮作废，调用方每轮刷新）。
                    const aggregated = aggregateConfirmationGaps(voterGaps);
                    if (aggregated.truncated) {
                        ctx.parseErrors.push(`phase6:r${confirmRound}: information_gaps capped at 10, extras dropped`);
                    }
                    return { tally: { A, respondents: resp, accepts: acc }, votes, newBlockers, gaps: aggregated.gaps, gapsBlock: aggregated.block };
                };
                // 有界修订（Phase 4 规则；R-12 修订角色排除完整作者集合并记录 decided_by）
                const reviseForBlockers = async (blockerIds) => {
                    const pool = [...risks, ...pendingRisks];
                    const blockerRisks = blockerIds
                        .map((id) => pool.find((r) => r.source_risk_id === id))
                        .filter((r) => !!r && r.status === 'open');
                    // pending blocker 先并入主台账（新版本的一部分）
                    for (const br of blockerRisks) {
                        const pi = pendingRisks.indexOf(br);
                        if (pi >= 0) {
                            pendingRisks.splice(pi, 1);
                            risks.push(br);
                            br.origin = `revision-r${confirmRound}`;
                        }
                    }
                    if (blockerRisks.length === 0)
                        return 'ok';
                    const advocateId = proposalById.get(selectedDir.representative).author;
                    const { criticId } = selectCritic(selectedDir, E, available, validBallots, dirOf, new Set([advocateId]));
                    const advProvider = available.get(advocateId);
                    const criProvider = criticId ? available.get(criticId) : undefined;
                    if (!advProvider || !criProvider || !criticId || advocateId === criticId) {
                        ctx.parseErrors.push('phase6: revision roles unavailable (no independent critic)');
                        return 'provider_failure';
                    }
                    const draftText = renderPackageText();
                    const blockerText = blockerRisks.map((r) => `- ${r.source_risk_id}: ${r.text}`).join('\n');
                    const revText = await call('revise6', advocateId, advProvider, FIX_PROMPT(topic, selectedDirectionId, `确认轮中新发现的阻断风险（必须处理）：\n${blockerText}`, `${repProposal().data.proposal}\n${draftText}`), 'role:phase6:revise');
                    const revRaw = parseJsonBlock(revText, ctx, 'phase6:revise');
                    if (revText === null)
                        return 'provider_failure';
                    if (!revRaw)
                        return 'validation_failed';
                    const revisedActions = revRaw.action_items && revRaw.action_items.length > 0
                        ? validateActionItems(revRaw.action_items, riskIds(), 'phase6:revise', ctx)
                        : finalPkg.actions;
                    if (!revisedActions)
                        return 'validation_failed';
                    replaceRiskDraft(risks, finalPkg.actions, revisedActions, 'phase6:revise', ctx);
                    applyRiskHandling(revRaw.risk_handling, risks, revisedActions, advocateId, 'phase6:revise', ctx);
                    registerNewRisks(revRaw.new_risks, risks, `revision-r${confirmRound}`, advocateId, 'phase6:revise', ctx);
                    // R-08：修订复核的批评者同样看到完整 handling 证据（绑定修订草案版本）
                    const revDraftHash = actionDraftHash(revisedActions);
                    const revisionScope = [...risks];
                    const critText = await call('revise6Review', criticId, criProvider, CRITIC_PROMPT(topic, selectedDirectionId, revisedActions.map((a) => `- ${formatActionItem(a, false)}`).join('\n'), riskTextFull(revisionScope, revisedActions, revDraftHash), true, criticBlockerIds(revisionScope)), 'role:phase6:review');
                    if (critText === null)
                        return 'provider_failure';
                    const critRaw = parseJsonBlock(critText, ctx, 'phase6:review');
                    // R-10：修订复核同样严格校验
                    const critValid = validateCriticOutput(critRaw, revisionScope, 'phase6:review', ctx);
                    if (!critValid)
                        return 'validation_failed';
                    recordRiskReview('phase6:review', criticId, revisedActions, revisionScope, ctx);
                    const critRawV = critValid;
                    registerNewRisks(critRawV.new_risks, risks, `revision-r${confirmRound}`, criticId, 'phase6:review', ctx);
                    const stillUnresolved = new Set(critRawV.blocking_unresolved ?? []);
                    finalPkg.actions = revisedActions;
                    for (const br of revisionScope.filter((r) => r.severity === 'blocker' && r.status === 'open')) {
                        if (stillUnresolved.has(br.source_risk_id))
                            continue;
                        // R-12：阻断风险关闭须记录 decided_by（非作者确认）
                        if (critRawV.verdict === 'pass') {
                            mitigateReviewedRisk(br, revisedActions, criticId, 'revisionReview', ctx);
                        }
                    }
                    audit.record('revision_done', {
                        round: confirmRound, advocate: advocateId, critic: criticId,
                        still_unresolved: [...stillUnresolved],
                    });
                    return 'ok';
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
                    confirmVotes = out.votes;
                    // 每轮确认后刷新缺口（重确认的新版本票不与旧版混用，缺口同理）。
                    finalGaps = out.gaps;
                    finalGapsBlock = out.gapsBlock;
                    const needResp = Math.max(c2.quorum_min, Math.ceil(E.length / 2));
                    // Phase 6 quorum：accept+reject+abstain 计响应（与 Phase 2 口径不同，R-03）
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
                        const revised = await reviseForBlockers(out.newBlockers);
                        if (revised !== 'ok') {
                            phases.push({ phase: 'phase6', status: 'failed', detail: 'revision failed' });
                            if (revised === 'validation_failed') {
                                return blocked('validation_failed', 'Bounded revision failed.');
                            }
                            return blocked('provider_failure', 'Bounded revision failed.', 'quorum_failed');
                        }
                        // 新版本：pending 非阻断风险并入台账（审计附注保留），重建快照
                        for (const pr of pendingRisks.splice(0))
                            risks.push(pr);
                        materialVersion++;
                        snapshot = buildSnapshot();
                        material_hash = materialHash(materialVersion, snapshot);
                        audit.record('package_snapshot', { version: materialVersion, material_hash, reason: 'revision' });
                        emit(`package v${materialVersion}: ${material_hash} (re-confirming)`);
                        continue; // 对新版本完整重确认
                    }
                    break;
                }
                phases.push({ phase: 'phase6', status: 'ok', detail: `round ${confirmRound}: A=${finalA}/${W_E}` });
                // R-12：独立支持按完整作者集合判定；M=1 非作者 decider 的票不因角色名排除
                const independentSupport = accepts.some((v) => !authorSet.has(v));
                audit.record('independence', { accepts, authors: [...authorSet], independentSupport });
                // R-21：A=0 或无独立支持 → 直接 deadlock，不消耗授权调用
                if (finalA === 0 || !independentSupport) {
                    phases.push({ phase: 'phase6', status: 'failed', detail: 'no grantable support (A=0 or no independent accept)' });
                    return deadlock(`无法形成决策：${finalA === 0 ? '零赞成' : '缺少非作者独立支持'}（§4.3，A=0 永不授予共识等级）。`);
                }
                level = computeConsensusLevel({
                    acceptWeight: finalA, frozenWeight: W_E,
                    independentSupport, deciderAuthorized: false,
                });
                // 低于阈值 → decider 授权调用（整场 ≤1 次）；refuse/undecidable → deadlock；调用失败 → blocked
                authorized = null;
                if (level === null) {
                    const text = await call('authorize', deciderId, deciderProvider, AUTHORIZE_PROMPT(topic, material_hash, `A=${finalA}, W_E=${W_E}, respondents=${respondents}`, dissentItems.map((d) => `- ${d.direction_id}: ${d.rejected_because}`).join('\n') || '(无)', renderPackageText(), snapshot.risks.filter((r) => r.status === 'open').map((r) => `- ${r.source_risk_id} [${r.severity}]: ${r.text}`).join('\n') || '(无)'), 'role:phase6:authorize');
                    const raw = parseJsonBlock(text, ctx, 'phase6:authorize');
                    const v = raw?.verdict;
                    authorized = v === 'authorize' || v === 'refuse' || v === 'undecidable' ? v : null;
                    if (authorized === 'authorize' && (typeof raw?.reason !== 'string' || !raw.reason.trim())) {
                        ctx.parseErrors.push('phase6:authorize: authorize requires a non-empty written reason');
                        authorized = 'undecidable';
                    }
                    audit.record('authorize_call', { verdict: authorized, reason: String(raw?.reason ?? '').slice(0, 200) });
                    if (authorized === 'authorize') {
                        level = computeConsensusLevel({
                            acceptWeight: finalA, frozenWeight: W_E,
                            independentSupport, deciderAuthorized: true,
                        });
                        if (level === null) {
                            phases.push({ phase: 'phase6', status: 'failed', detail: 'authorized but level still null' });
                            return blocked('validation_failed', 'Decider authorized but consensus level still not grantable.');
                        }
                    }
                    else if (authorized === 'refuse' || authorized === 'undecidable') {
                        phases.push({ phase: 'phase6', status: 'failed', detail: `authorize ${authorized}` });
                        return deadlock(`Decider ${authorized === 'refuse' ? '拒绝' : '无法裁决'}授权：${String(raw?.reason ?? '').slice(0, 500)}`);
                    }
                    else {
                        phases.push({ phase: 'phase6', status: 'failed', detail: 'authorize call failed' });
                        return blocked('provider_failure', 'Decider authorization call failed.');
                    }
                }
                // ---- 终态校验（R-18 严格行动 schema + §6 host 校验清单） ----
                const finalErrors = [];
                if (!dirById.has(selectedDirectionId))
                    finalErrors.push('selected direction missing');
                // 哈希一致：快照不可变，重算必须一致
                if (materialHash(materialVersion, snapshot) !== material_hash)
                    finalErrors.push('material hash mismatch');
                // 行动 schema（针对已确认快照再验一次）
                const revalidated = validateActionItems(snapshot.action_items, new Set(risks.map((r) => r.source_risk_id)), 'final', ctx);
                if (!revalidated || revalidated.length === 0)
                    finalErrors.push('final action items invalid or empty');
                // 风险台账无未处理阻断项（包相关范围）
                const openBlockers = snapshot.risks.filter((r) => r.status === 'open' && r.severity === 'blocker');
                if (openBlockers.length > 0) {
                    finalErrors.push(`open blockers: ${openBlockers.map((r) => r.source_risk_id).join(',')}`);
                }
                for (const r of snapshot.risks) {
                    if (r.status === 'mitigated' && (!hasCurrentRiskHandling(r, snapshot.action_items) || r.review_draft_hash !== actionDraftHash(snapshot.action_items))) {
                        finalErrors.push(`stale mitigation evidence: ${r.source_risk_id}`);
                    }
                }
                // dissent 覆盖 required_dissent_ids（选后口径重算）
                {
                    const winnerTop1 = dirById.get(selectedDirectionId).top1;
                    // R-06：终态 dissent 覆盖用方向聚合值（与选择后口径一致）
                    const filteredTop1 = new Map();
                    for (const d of candidateCatalog) {
                        if (d.direction_id === selectedDirectionId)
                            continue;
                        filteredTop1.set(d.direction_id, d.top1);
                    }
                    const need = new Set(requiredDissentIds({
                        filteredTop1,
                        winnerTop1,
                        finalRejected: viable.length > 1 ? viable.filter((d) => d.direction_id !== selectedDirectionId).map((d) => d.direction_id) : [],
                        mergedIds,
                    }));
                    const got = new Set(dissentItems.map((d) => d.direction_id));
                    const missing = [...need].filter((id) => !got.has(id));
                    if (missing.length > 0)
                        finalErrors.push(`dissent missing: ${missing.join(',')}`);
                }
                if (finalA !== accepts.length)
                    finalErrors.push('accept count mismatch');
                if (level === null)
                    finalErrors.push('no consensus level');
                if (finalErrors.length > 0) {
                    phases.push({ phase: 'phase6', status: 'failed', detail: `final validation: ${finalErrors.join('; ')}` });
                    audit.record('final_validation_failed', { errors: finalErrors });
                    return blocked('validation_failed', `Final validation failed: ${finalErrors.join('; ')}.`);
                }
                phases.push({ phase: 'final_validation', status: 'ok', detail: `level=${level}` });
                emitCheckpointFor('phase6');
            }
            // ---- 结果拼装 tail（fresh 与 phase6 断点续跑共用） ----
            // 到达这里时 level 必非空：fresh 路径上 null level 在终态校验前已
            // 终结（blocked/deadlock）；phase6 断点上的 level 经校验亦非空。
            if (level === null)
                throw new Error('checkpoint: consensus level missing at assembly');
            // pending 非阻断风险并入台账（审计附注保留，不改写已确认快照，R-15）
            for (const pr of pendingRisks.splice(0)) {
                risks.push(pr);
                audit.record('risk_retained_as_note', { risk_id: pr.source_risk_id, severity: pr.severity });
            }
            // ---- 结果组装（R-25 判别 union，经构造器校验） ----
            audit.record('terminal', { status: 'completed', level });
            return completedResult({
                ...baseFields({ stop_reason: 'confirmed', conclusion: finalPkg.conclusion }),
                consensus_level: level,
                selected_direction_id: selectedDirectionId,
                decision_rationale: decisionRationale,
                material_hash,
                material_version: materialVersion,
                confirmation: {
                    round: confirmRound, A: finalA, W_E,
                    window_ms: c2.confirm_window_ms, late_votes: usage.filter((u) => u.late).length,
                    respondents,
                },
                quorum: { phase: 'phase6', respondents, required: Math.max(c2.quorum_min, Math.ceil(E.length / 2)) },
                authorized,
                action_items: finalPkg.actions,
                dissent: dissentItems,
                confidence: finalPkg.confidence,
            });
        }
        catch (err) {
            // A cancelled run is not a result: rethrow so the caller sees the
            // abort (JobManager pause-marks) instead of a blocked settlement
            // that would delete the pause checkpoint. No terminal audit event:
            // the run is paused, not terminal. Security failures likewise
            // rethrow: they are run-fatal, never a blocked result.
            if (currentSignal()?.aborted)
                throw err;
            if (err instanceof SecurityFailure) {
                // Run-level cancel (round-2 item 4): abort the run controller so
                // in-flight sibling calls are cancelled before this rethrow
                // settles the run's promise.
                runController.abort();
                throw err;
            }
            if (err instanceof ResumeRefusedError)
                throw err;
            if (err instanceof BudgetExceeded) {
                audit.record('terminal', { status: 'blocked', block_reason: 'budget_exhausted', detail: err.detail ?? err.message });
                // 注意：此时可能零调用（准入失败）—— frozenE 可能为空，属正常
                return blockedResult({
                    ...baseFields({ stop_reason: 'budget_exhausted', conclusion: err.detail ?? err.message }),
                    block_reason: 'budget_exhausted',
                });
            }
            audit.record('terminal', { status: 'blocked', block_reason: 'provider_failure', detail: err.message?.slice(0, 200) });
            return blockedResult({
                ...baseFields({ stop_reason: 'quorum_failed', conclusion: `Unexpected error: ${err.message?.slice(0, 300)}` }),
                block_reason: 'provider_failure',
            });
        }
    }));
}
