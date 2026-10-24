/**
 * 结构化审计账本（R-19 / §12）。
 *
 * - 事件结构化（含配置快照、匿名映射、原始输出、票面、逐票四元组、
 *   风险转换、usage），不再是字符串数组；
 * - hash_chain 由 host 对规范化事件计算：每个事件的哈希链入上一个
 *   事件的哈希（创世 prev='genesis'），chain_head 为最后一个事件的哈希；
 * - 关键聚合（计分/分级/合并）可凭账本重放，无需重新调用模型；
 * - 无外部可信锚点时只宣称"可审计、可重放"，不宣称不可篡改。
 */
import { canonicalize, sha256Hex } from './host.js';
import type { AuditEvent, ConsensusAudit } from './types.js';

export class AuditLedger {
  private events: AuditEvent[] = [];
  private seq = 0;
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
  private readonly seed: { count: number; tail: string } | undefined;

  constructor(seed?: { count: number; tail: string }) {
    this.seed = seed;
    if (seed) this.seq = seed.count;
  }

  /** 记录一个结构化事件，返回该事件（含链哈希）。 */
  record(kind: string, data: Record<string, unknown> = {}): AuditEvent {
    const prev = this.events.length === 0 ? (this.seed?.tail ?? 'genesis') : this.events[this.events.length - 1].hash;
    const seq = ++this.seq;
    const t = new Date().toISOString();
    const hash = sha256Hex(canonicalize({ seq, t, kind, prev, data }));
    const ev: AuditEvent = { seq, t, kind, prev, hash, data };
    this.events.push(ev);
    return ev;
  }

  /** 终态快照：事件数组 + 链头。 */
  snapshot(): ConsensusAudit {
    const events = [...this.events];
    return {
      events,
      chain_head: events.length > 0 ? events[events.length - 1].hash : (this.seed?.tail ?? sha256Hex('genesis')),
    };
  }

  /**
   * 校验链完整性（重放用）：每个事件的 prev 必须等于上一个事件的 hash，
   * 且 hash 必须能由内容重算。返回首个断裂位置，-1 表示完整。
   * 对种子化账本，链从前缀尾哈希开始校验（首个新事件的 prev 即前缀 tail）。
   */
  verify(): number {
    let prev = this.seed?.tail ?? 'genesis';
    for (let i = 0; i < this.events.length; i++) {
      const e = this.events[i];
      if (e.seq !== (this.seed?.count ?? 0) + i + 1) return i;
      if (e.prev !== prev) return i;
      const recomputed = sha256Hex(canonicalize({ seq: e.seq, t: e.t, kind: e.kind, prev: e.prev, data: e.data }));
      if (recomputed !== e.hash) return i;
      prev = e.hash;
    }
    return -1;
  }

  get length(): number {
    return this.events.length;
  }

  /** 前缀事件数 + 本账本新事件数：下一个断点的 digest count。 */
  get totalEvents(): number {
    return (this.seed?.count ?? 0) + this.events.length;
  }
}
