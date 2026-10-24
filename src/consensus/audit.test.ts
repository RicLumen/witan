/**
 * 审计账本种子校验（切片 2 评审 checklist 补点）。
 *
 * verify() 必须同时验三项：seq 从种子 count 连续、prev 链连续、
 * 事件哈希重算一致；任一不符返回首个坏事件下标，整链通过返回 -1。
 */
import { describe, it, expect } from 'vitest';
import { AuditLedger } from './audit.js';

describe('AuditLedger 种子 verify', () => {
  it('种子账本：新事件 seq 从 count+1 起、prev 接前缀 tail、verify 通过', () => {
    const ledger = new AuditLedger({ count: 5, tail: 'f'.repeat(64) });
    const e1 = ledger.record('terminal', { status: 'completed' });
    const e2 = ledger.record('terminal', { status: 'completed' });
    expect(e1.seq).toBe(6);
    expect(e1.prev).toBe('f'.repeat(64));
    expect(e2.seq).toBe(7);
    expect(e2.prev).toBe(e1.hash);
    expect(ledger.verify()).toBe(-1);
    expect(ledger.totalEvents).toBe(7);
    expect(ledger.snapshot().chain_head).toBe(e2.hash);
  });

  it('无种子账本行为不变：seq 从 1 起、verify 通过', () => {
    const ledger = new AuditLedger();
    const e1 = ledger.record('a', {});
    expect(e1.seq).toBe(1);
    expect(e1.prev).toBe('genesis');
    expect(ledger.verify()).toBe(-1);
  });

  it('事件内容被改：verify 定位到坏事件', () => {
    const ledger = new AuditLedger({ count: 2, tail: 'a'.repeat(64) });
    ledger.record('a', { x: 1 });
    ledger.record('b', { x: 2 });
    // snapshot() 返回数组浅拷贝，事件对象共享引用，可模拟篡改。
    const events = ledger.snapshot().events;
    (events[1].data as Record<string, unknown>).x = 99;
    expect(ledger.verify()).toBe(1);
  });

  it('seq 被改：verify 定位到坏事件（哈希也会破，但 seq 先验）', () => {
    const ledger = new AuditLedger({ count: 2, tail: 'a'.repeat(64) });
    ledger.record('a', {});
    const events = ledger.snapshot().events;
    (events[0] as unknown as Record<string, unknown>).seq = 99;
    expect(ledger.verify()).toBe(0);
  });
});
