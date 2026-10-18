import type { AuditEvent, ConsensusAudit } from './types.js';
export declare class AuditLedger {
    private events;
    private seq;
    /** 记录一个结构化事件，返回该事件（含链哈希）。 */
    record(kind: string, data?: Record<string, unknown>): AuditEvent;
    /** 终态快照：事件数组 + 链头。 */
    snapshot(): ConsensusAudit;
    /**
     * 校验链完整性（重放用）：每个事件的 prev 必须等于上一个事件的 hash，
     * 且 hash 必须能由内容重算。返回首个断裂位置，-1 表示完整。
     */
    verify(): number;
    get length(): number;
}
