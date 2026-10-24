import type { AuditEvent, ConsensusAudit } from './types.js';
export declare class AuditLedger {
    private events;
    private seq;
    /**
     * Checkpoint-resume seed (item 4 slice 2): audit events themselves
     * never enter a checkpoint — only the prefix digest { count, tail }.
     * A resumed ledger continues from the GIVEN digest: new events take
     * seq count+1… and chain prev from the given tail. That is appending
     * relative to the supplied digest, not authentication of the lost
     * prefix — the prefix events themselves are NOT recovered (they live
     * only in the crashed run's lost memory), and a well-shaped but
     * foreign digest would seed a chain that verifies against itself.
     * Unseeded ledgers behave exactly as before.
     */
    private readonly seed;
    constructor(seed?: {
        count: number;
        tail: string;
    });
    /** 记录一个结构化事件，返回该事件（含链哈希）。 */
    record(kind: string, data?: Record<string, unknown>): AuditEvent;
    /** 终态快照：事件数组 + 链头。 */
    snapshot(): ConsensusAudit;
    /**
     * 校验链完整性（重放用）：每个事件的 prev 必须等于上一个事件的 hash，
     * 且 hash 必须能由内容重算。返回首个断裂位置，-1 表示完整。
     * 对种子化账本，链从前缀尾哈希开始校验（首个新事件的 prev 即前缀 tail）。
     */
    verify(): number;
    get length(): number;
    /** 前缀事件数 + 本账本新事件数：下一个断点的 digest count。 */
    get totalEvents(): number;
}
