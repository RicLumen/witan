/** 构造 completed：运行时校验互斥字段（类型之外的第二道锁）。 */
export function completedResult(init) {
    if (!init.action_items || init.action_items.length === 0) {
        throw new Error('completedResult: action_items must be non-empty (§3 completed 定义)');
    }
    if (!init.material_hash)
        throw new Error('completedResult: material_hash required');
    if (!init.selected_direction_id)
        throw new Error('completedResult: selected_direction_id required');
    return { protocol_version: 'witan-consensus/v2', status: 'completed', ...init };
}
export function blockedResult(init) {
    if (!init.block_reason)
        throw new Error('blockedResult: block_reason required');
    return {
        protocol_version: 'witan-consensus/v2',
        status: 'blocked',
        consensus_level: null,
        action_items: [],
        ...init,
    };
}
export function deadlockResult(init) {
    if (!init.block_reason)
        throw new Error('deadlockResult: block_reason required');
    return {
        protocol_version: 'witan-consensus/v2',
        status: 'deadlock',
        consensus_level: null,
        action_items: [],
        ...init,
    };
}
// ---------------------------------------------------------------------------
// 配置（§9）
// ---------------------------------------------------------------------------
/**
 * Default cap when `budget_cap_tokens` is omitted. Scales with the
 * deliberator count. A fixed 205000 blocked a normal 3-deliberator run
 * (T_upper 209058 on a ~330-character topic). 100_000 per deliberator
 * admits that run (3 → 300000) and the historical 4-person bound
 * (~253000 → 400000). A longer topic or a larger roster can still
 * exceed it; admission then names `consensus_v2.budget_cap_tokens`
 * and the minimum to set. N is at least 2, the same floor the
 * admission bound uses.
 */
export function defaultBudgetCapTokens(deliberators) {
    return 100_000 * Math.max(2, deliberators);
}
/**
 * Default shortlist size when `K_select` is omitted. A fixed 3 sends
 * every direction to refine in a 3-person first-choice cycle (each
 * proposal has one top-1 vote, so all three are supported). min(3, n-1)
 * keeps one direction out of that cycle. n is at least 2, the same
 * floor admission uses. An explicit K_select is left alone.
 */
export function defaultKSelect(deliberators) {
    const n = Math.max(2, deliberators);
    return Math.min(3, n - 1);
}
/** §9 默认值（文档字面）。 */
export const DEFAULT_CONSENSUS_V2 = {
    k_top: 2,
    // Static illustration for n≥4. An omitted K_select is replaced with
    // defaultKSelect(N) before Phase 2, the same way the budget cap is.
    K_select: 3,
    quorum_min: 2,
    dedup_tau_auto: 0.88,
    dedup_tau_low: 0.75,
    dedup_model: '',
    dedup_strict: false,
    refine_rounds: 1,
    require_peer_review: false,
    gray_zone_batch: true,
    confirm_revote_max: 1,
    confirm_window_ms: 120000,
    max_pairs: 66,
    risk_accept_authority: 'decider',
    weights: 'equal',
    // 3-deliberator illustration. The engine replaces an omitted cap
    // with defaultBudgetCapTokens(N) before admission. Heuristic only.
    budget_cap_tokens: defaultBudgetCapTokens(3),
};
/** 合并配置与默认值。 */
export function resolveConsensusV2Config(cfg) {
    return { ...DEFAULT_CONSENSUS_V2, ...(cfg ?? {}) };
}
/**
 * 配置合法性校验（R-23）。
 * 顺序：先校验原始字段类型（防 YAML 字符串 "false" 等），再合并默认值，
 * 最后对 resolved 配置做交叉字段与范围检查。所有入口（CLI/MCP/直接调用）
 * 共用同一校验。
 */
export function validateConsensusV2Config(raw) {
    if (raw === undefined)
        return;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('consensus_v2 must be an object');
    }
    const cfg = raw;
    // 1) 原始类型校验
    const numFields = [
        'k_top', 'K_select', 'quorum_min', 'dedup_tau_auto', 'dedup_tau_low',
        'refine_rounds', 'confirm_revote_max', 'confirm_window_ms', 'max_pairs',
        'budget_cap_tokens',
    ];
    for (const f of numFields) {
        const v = cfg[f];
        if (v !== undefined && typeof v !== 'number') {
            throw new Error(`consensus_v2.${f} must be a number, got ${typeof v} (${String(v).slice(0, 40)})`);
        }
    }
    for (const f of ['dedup_strict', 'require_peer_review', 'gray_zone_batch']) {
        const v = cfg[f];
        if (v !== undefined && typeof v !== 'boolean') {
            throw new Error(`consensus_v2.${f} must be a boolean, got ${typeof v} (${String(v).slice(0, 40)})`);
        }
    }
    if (cfg.dedup_model !== undefined && typeof cfg.dedup_model !== 'string') {
        throw new Error(`consensus_v2.dedup_model must be a string, got ${typeof cfg.dedup_model}`);
    }
    if (cfg.risk_accept_authority !== undefined &&
        cfg.risk_accept_authority !== 'decider' &&
        cfg.risk_accept_authority !== 'user') {
        throw new Error(`consensus_v2.risk_accept_authority must be decider|user, got ${cfg.risk_accept_authority}`);
    }
    if (cfg.weights !== undefined && cfg.weights !== 'equal') {
        throw new Error(`consensus_v2.weights must be "equal", got ${cfg.weights}`);
    }
    // 2) 合并默认值后做范围 + 交叉校验（覆盖"只配一半"的倒置组合）
    const r = resolveConsensusV2Config(cfg);
    const int = (v, name, min, max) => {
        if (!Number.isInteger(v) || v < min || v > max) {
            throw new Error(`consensus_v2.${name} must be an integer in [${min}, ${max}], got ${v}`);
        }
    };
    const num = (v, name, min, max) => {
        if (!Number.isFinite(v) || v < min || v > max) {
            throw new Error(`consensus_v2.${name} must be a number in [${min}, ${max}], got ${v}`);
        }
    };
    int(r.k_top, 'k_top', 1, 10);
    int(r.K_select, 'K_select', 1, 10);
    int(r.quorum_min, 'quorum_min', 2, 100);
    num(r.dedup_tau_auto, 'dedup_tau_auto', 0, 1);
    num(r.dedup_tau_low, 'dedup_tau_low', 0, 1);
    if (r.dedup_tau_low > r.dedup_tau_auto) {
        throw new Error(`consensus_v2.dedup_tau_low (${r.dedup_tau_low}) must not exceed dedup_tau_auto (${r.dedup_tau_auto})`);
    }
    int(r.refine_rounds, 'refine_rounds', 1, 2);
    int(r.confirm_revote_max, 'confirm_revote_max', 0, 5);
    int(r.confirm_window_ms, 'confirm_window_ms', 1000, 3600000);
    int(r.max_pairs, 'max_pairs', 1, 1000);
    int(r.budget_cap_tokens, 'budget_cap_tokens', 1, Number.MAX_SAFE_INTEGER);
}
