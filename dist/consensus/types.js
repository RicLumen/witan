/**
 * 共识协议 v2 的类型与默认配置。
 *
 * 逐字对应 docs/consensus-v2.md：§5 各阶段 JSON Schema、§9 配置项、
 * §3 运行状态模型。模型产出与 host 信封分离（§10）：模型只产出数据字段，
 * proposal_id / direction_id / material_hash 等一律由 host 附加。
 */
/** §9 默认值（文档字面）。 */
export const DEFAULT_CONSENSUS_V2 = {
    k_top: 2,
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
    budget_cap_tokens: 200000,
};
/** 合并配置与默认值。 */
export function resolveConsensusV2Config(cfg) {
    return { ...DEFAULT_CONSENSUS_V2, ...(cfg ?? {}) };
}
/** 配置合法性校验（范围错误直接抛错）。 */
export function validateConsensusV2Config(cfg) {
    const num = (v, name, min, max) => {
        if (v === undefined)
            return;
        if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
            throw new Error(`consensus_v2.${name} must be a number in [${min}, ${max}], got ${v}`);
        }
    };
    const int = (v, name, min, max) => {
        if (v === undefined)
            return;
        if (!Number.isInteger(v) || v < min || v > max) {
            throw new Error(`consensus_v2.${name} must be an integer in [${min}, ${max}], got ${v}`);
        }
    };
    int(cfg.k_top, 'k_top', 1, 10);
    int(cfg.K_select, 'K_select', 1, 10);
    int(cfg.quorum_min, 'quorum_min', 2, 100);
    num(cfg.dedup_tau_auto, 'dedup_tau_auto', 0, 1);
    num(cfg.dedup_tau_low, 'dedup_tau_low', 0, 1);
    if (cfg.dedup_tau_auto !== undefined &&
        cfg.dedup_tau_low !== undefined &&
        cfg.dedup_tau_low > cfg.dedup_tau_auto) {
        throw new Error('consensus_v2.dedup_tau_low must not exceed dedup_tau_auto');
    }
    int(cfg.refine_rounds, 'refine_rounds', 1, 2);
    int(cfg.confirm_revote_max, 'confirm_revote_max', 0, 5);
    int(cfg.confirm_window_ms, 'confirm_window_ms', 1000, 3600000);
    int(cfg.max_pairs, 'max_pairs', 1, 1000);
    if (cfg.risk_accept_authority !== undefined && !['decider', 'user'].includes(cfg.risk_accept_authority)) {
        throw new Error(`consensus_v2.risk_accept_authority must be decider|user, got ${cfg.risk_accept_authority}`);
    }
    if (cfg.weights !== undefined && cfg.weights !== 'equal') {
        throw new Error(`consensus_v2.weights must be "equal", got ${cfg.weights}`);
    }
}
