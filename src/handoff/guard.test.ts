/**
 * Acceptance 10 runtime guard, in its own file so the module
 * substitutes cannot leak into other test files: every process-
 * spawning entry point in node:child_process and every provider
 * entry point in the factory is replaced with a throwing substitute.
 * If any handoff handler — success, replay, or rejection path —
 * reached for execution or a provider, these tests would explode
 * with the guard's error rather than pass.
 */
import { describe, expect, it, vi } from 'vitest';

const bomb = (what: string) => () => {
  throw new Error(`guard: ${what} must never be called from the handoff layer`);
};

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  return {
    ...orig,
    spawn: bomb('child_process.spawn'),
    spawnSync: bomb('child_process.spawnSync'),
    exec: bomb('child_process.exec'),
    execSync: bomb('child_process.execSync'),
    execFile: bomb('child_process.execFile'),
    execFileSync: bomb('child_process.execFileSync'),
    fork: bomb('child_process.fork'),
  };
});

vi.mock('../providers/factory.js', () => ({
  createProvider: bomb('createProvider'),
  withProviderScope: bomb('withProviderScope'),
  resolveParticipants: bomb('resolveParticipants'),
}));

import { HandoffStore } from './store.js';
import { buildHandoffTools } from './tools.js';
import type { Job } from '../mcp/jobs.js';

function v1Job(): Job {
  return {
    id: 'job-g',
    status: 'completed',
    startedAt: '2026-10-22T00:00:00.000Z',
    progress: [],
    result: {
      status: 'completed',
      actionItems: [{ id: 'action-1', title: 'Do it', detail: 'D', owner: 'executor', verification: 'V' }],
    } as unknown as Job['result'],
  } as Job;
}

describe('zero-execution runtime guard', () => {
  it('all five handlers run success, replay, and rejection paths without touching execution/provider entry points', async () => {
    const store = new HandoffStore();
    const job = v1Job();
    const tools = buildHandoffTools(store, (id) => (id === 'job-g' ? job : undefined));
    const call = (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.definition.name === name)!.handler(args);

    const created = (await call('create_handoff', { job_id: 'job-g' })) as {
      handoff_id: string; actions: { action_key: string }[];
    };
    await call('create_handoff', { job_id: 'job-g' }); // replay
    const hid = created.handoff_id;
    const key = created.actions[0].action_key;

    await call('add_host_action', { handoff_id: hid, source_action_id: 'x', source: { text: 'X' }, host: 'guard' });
    await call('report_disposition', {
      handoff_id: hid, disposition_id: 'd1', action_key: key, disposition: 'accepted', host: 'guard', at: '2026-10-22T00:00:00Z',
    });
    const rec = {
      handoff_id: hid, receipt_id: 'r1', action_key: key, attempt_id: 'a1', host: 'guard',
      at: '2026-10-22T00:01:00Z', outcome: 'succeeded', evidence: [],
    };
    await call('report_receipt', rec);
    await call('report_receipt', rec); // replay
    await expect(call('report_receipt', { ...rec, outcome: 'failed' })).rejects.toThrow(/different payload/);
    await expect(call('create_handoff', { job_id: 'job-missing' })).rejects.toThrow(/unknown job_id/);
    const st = (await call('handoff_status', { handoff_id: hid })) as { rollup: { counts: unknown } };
    expect(st.rollup.counts).toEqual({ actions: 2, reported_actions: 1, receipts: 1, dispositions: 1, assignments: 0, open_assignments: 0, overdue_assignments: 0 });
  });
});
