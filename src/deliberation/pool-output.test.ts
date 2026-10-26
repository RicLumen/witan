import { describe, expect, it } from 'vitest';
import { formatPoolObservation } from './output.js';

describe('S4 pool observation display', () => {
  it('returns null without an observation', () => {
    expect(formatPoolObservation('group:g', undefined)).toBeNull();
  });

  it('renders a full observation with source and time', () => {
    expect(formatPoolObservation('group:g', {
      billing_type: 'subscription', pool_state: 'verified', window: 'weekly',
      reset_at: '2026-11-02T00:00:00.000Z', remaining: 8, remaining_unit: 'requests',
      remaining_source: 'gateway', remaining_observed_at: '2026-10-26T19:00:00.000Z',
      max_concurrency: 5,
    })).toBe('group:g: 订阅 / 池已证实（配置声明，归属未核验） / 窗口 weekly / 重置 2026-11-02T00:00:00.000Z / 剩余 8 requests / 声明并发上限 5（未强制）（网关报告，观测于 2026-10-26T19:00:00.000Z）');
  });

  it('renders unknown remaining without a provenance claim', () => {
    expect(formatPoolObservation('group:g', { billing_type: 'subscription', pool_state: 'declared' }))
      .toBe('group:g: 订阅 / 池已声明 / 剩余未知');
  });

  it('renders zero remaining as zero, never as unknown', () => {
    expect(formatPoolObservation('group:g', { remaining: 0, remaining_source: 'manual' }))
      .toBe('group:g: 剩余 0（手动登记，观测时间未知）');
  });

  it('renders unknown source and time explicitly', () => {
    expect(formatPoolObservation('group:g', { remaining: 42 }))
      .toBe('group:g: 剩余 42（来源未知，观测时间未知）');
  });

  it('renders api billing and unknown pool state', () => {
    expect(formatPoolObservation('group:g', { billing_type: 'api', pool_state: 'unknown' }))
      .toBe('group:g: 按量 / 池未知 / 剩余未知');
  });
});
