/**
 * 共识协议 v2 编排器（docs/protocols/consensus-v2.md §5 六阶段）。
 *
 * - 逐字按设计文档实现；v1（src/deliberation/）不动，两者共存。
 * - 所有聚合/校验走 host.ts 纯函数；provider 只做"发 prompt 收 JSON"。
 * - 预算（R-01/§7.3）：名义估算 + token 上界 + 两层预留（准入原子预留、
 *   每次实际尝试预留/结算）；usage 缺失按上界计入；小预算零调用。
 * - zero-tool 准入（R-02/§2 P5）：只接受 toolPolicy='disabled' 的 provider。
 * - 失败模型：每调用隔离；终态走 §3 completed/blocked/deadlock（R-25 判别 union）。
 */
import type { ParticipantConfig, WitanConfig } from '../config/types.js';
import type { AIProvider, ChatMessage } from '../providers/types.js';
import type { EffortDiagnostic } from '../models/catalog.js';
import { QuotaScheduler } from '../deliberation/scheduler.js';
import type { PendingStage } from '../deliberation/checkpoint.js';
import { type ConsensusActionItem, type ConsensusResultV2, type RiskDecisionInput, type RiskRecord, type ValidBallot } from './types.js';
import { EmbeddingProvider } from './embedding.js';
import { type Checkpoint } from '../deliberation/checkpoint.js';
import { type EvidenceCapability } from '../admission/evidence.js';
export interface ConsensusOptions {
    onEvent?: (event: string) => void;
    createProvider?: (id: string, cfg: ParticipantConfig) => AIProvider;
    /** Restricted-read evidence per participant id (spec §8); see DeliberationOptions. */
    evidenceByParticipant?: Record<string, EvidenceCapability>;
    /**
     * Per-call docs supplier for restricted-read providers (slice 1 engine
     * integration): called with (participantId, phase) before each model
     * call, where phase is the engine's current phase key ('phase1'..'phase6');
     * a non-empty return is passed as restrictedRead.docs on that call.
     * Absent/empty leaves prompts unchanged (a configured provider still
     * sandboxes, with an empty docs dir). Restored calls are never re-issued,
     * so the supplier is only consulted for fresh calls.
     */
    restrictedReadDocs?: (participantId: string, phase: string) => {
        name: string;
        content: string;
    }[] | undefined;
    embedding?: EmbeddingProvider;
    runId?: string;
    /** 共享配额账本（R-24）：MCP 注入 JobManager 的 ledger；未注入时由引擎自建。 */
    scheduler?: QuotaScheduler;
    /**
     * Checkpoint resume (item 4 slices 2–3; mirrors the v1 contract).
     * resumeFrom carries the run's identity: topic, frozen roster and
     * frozen protocol parameters come from it, never from fresh config.
     * checkpointJobId + onCheckpoint enable boundary checkpoint emission
     * (sync sink; a sink failure fails the run, same fail-stop as v1).
     * Slice 3 consumes a checkpoint's pending (graceful-pause output):
     * the in-flight phase's settled calls restore verbatim, absent ones
     * re-issue. pendingHolder carries the current run's in-flight pending
     * out to the caller (shutdown flush) — absent = pause at boundary
     * granularity only.
     */
    resumeFrom?: Checkpoint;
    checkpointJobId?: string;
    onCheckpoint?: (cp: Checkpoint) => void;
    pendingHolder?: {
        current: PendingStage | undefined;
    };
    /** risk_accept_authority=user：由 host 收集当前草案的用户书面批准。缺省保持 open。 */
    requestRiskDecisions?: (request: {
        topic: string;
        direction_id: string;
        draft_hash: string;
        action_items: ConsensusActionItem[];
        risks: RiskRecord[];
    }) => Promise<RiskDecisionInput[]>;
    /**
     * reasoning_effort diagnostics snapshot (runtime spec §2/§5): invoked
     * once, right after participant resolution at run preparation, with
     * one frozen record per constructed participant. Reporting surfaces
     * (MCP job metadata, CLI summary) consume it; it is NOT part of the
     * consensus result and never feeds protocol decisions.
     */
    onEffortDiagnostics?: (diagnostics: EffortDiagnostic[]) => void;
}
interface Direction {
    direction_id: string;
    members: string[];
    representative: string;
    merged_from: string[];
    co_authors: string[];
    /** 完整作者集合：代表作者 + co_authors（R-12 独立性判定用）。 */
    authorSet: Set<string>;
    top1: number;
    score: number;
}
/**
 * 批评者选择（R-22）：区分"是否评价过"与分数，不用 -1 哨兵。
 * 1. 首选：有真实不同偏好（top-1 投了其他方向）且给本方向打过分的非作者，按真实最低分排序；
 * 2. 无 → 任一可用非作者，标记 independent_reviewer（明确不是实际反对者）；
 * 3. 仍无 → null（调用方按 require_peer_review 决定阻塞或降级）。
 * 排除：主张者（含候补）、代表原作者、全部 co_authors（R-12 用完整作者集合）。
 */
export declare function selectCritic(d: Direction, E: string[], available: Map<string, AIProvider>, validBallots: ValidBallot[], dirOf: (pid: string) => string, excludeExtra?: Set<string>): {
    criticId: string | null;
    independent: boolean;
};
export declare function deliberateV2(topic: string, config: WitanConfig, opts?: ConsensusOptions): Promise<ConsensusResultV2>;
export type { ChatMessage };
