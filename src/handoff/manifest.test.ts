/**
 * Slice 3 tests (HIL spec acceptance 2 + tool wiring): deterministic
 * manifest rendering (risk three-state, authorization statement,
 * confirmation checklist, report-back template), the two new MCP
 * tools end-to-end, include_manifests returning the stored text
 * verbatim (also after a restart), and re-render never happening.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Job } from '../mcp/jobs.js';
import { HandoffStore } from './store.js';
import { buildHandoffTools } from './tools.js';
import { renderManifest } from './manifest.js';
import type { HandoffAction, HumanAssignmentInput } from './types.js';

function finishedJob(): Job {
  return {
    id: 'job-hil3',
    status: 'completed',
    startedAt: '2026-10-24T00:00:00.000Z',
    progress: [],
    result: {
      status: 'completed',
      actionItems: [
        { id: 'a1', title: 'Sign the vendor form at the branch office', detail: 'In person', owner: 'ops', verification: 'Stamped copy' },
      ],
    } as unknown as Job['result'],
  } as Job;
}

type Tool = ReturnType<typeof buildHandoffTools>[number];

function setup() {
  const store = new HandoffStore();
  const jobs = new Map([['job-hil3', finishedJob()]]);
  const tools = buildHandoffTools(store, (id) => jobs.get(id));
  const call = (name: string, args: Record<string, unknown>) =>
    tools.find((t: Tool) => t.definition.name === name)!.handler(args);
  return { store, tools, call };
}

const ASSIGNMENT = {
  assignment_id: 'as-1',
  action_key: '',
  created_by: 'ops-host',
  at: '2026-10-24T01:00:00Z',
  executor_label: 'front-desk Li',
  instructions: 'Go to the branch office, sign the vendor form, and bring back the stamped copy.',
  context: 'The vendor form is attached to ticket #42.',
  environment: 'Branch office, 3F front desk',
  expected_result: 'A stamped copy of the form whose stamp matches the office seal.',
  stop_conditions: ['The form amount differs from the ticket.'],
  confirmation_requirements: ['Photo ID matches the name on the form'],
  due_at: '2026-10-25T01:00:00+08:00',
};

async function handoffWithAssignment(call: (n: string, a: Record<string, unknown>) => Promise<unknown>) {
  const h = (await call('create_handoff', { job_id: 'job-hil3' })) as {
    handoff_id: string;
    actions: { action_key: string }[];
  };
  const created = (await call('create_human_assignment', {
    ...ASSIGNMENT,
    handoff_id: h.handoff_id,
    action_key: h.actions[0].action_key,
    risk_notes: [
      { category: 'money', detail: 'Amount on the form moves funds', source: 'deliberation' },
      { category: 'identity', detail: 'Signer identity not yet evaluated', source: 'unassessed' },
    ],
  })) as { manifest: string; manifest_digest: string };
  return { handoff_id: h.handoff_id, action_key: h.actions[0].action_key, created };
}

describe('manifest renderer (template v1)', () => {
  const action: HandoffAction = {
    action_key: 'h_x:native:a1',
    source_action_id: 'a1',
    host_added: false,
    source: { id: 'a1', text: 'Sign the vendor form at the branch office', owner: 'ops', risk_refs: ['r1'] },
  };
  const input: HumanAssignmentInput = {
    ...ASSIGNMENT,
    handoff_id: 'h_x',
    action_key: action.action_key,
    risk_notes: [{ category: 'money', detail: 'Amount moves funds', source: 'deliberation' }],
  };

  it('is deterministic and carries every frozen section', () => {
    const a = renderManifest(input, action, 'abc123');
    const b = renderManifest(input, action, 'abc123');
    expect(a.manifest).toBe(b.manifest);
    expect(a.template_version).toBe(1);
    for (const needle of [
      '# Human Task Manifest',
      '- Assignment: as-1',
      '- Content digest (manifest_digest): abc123',
      'Sign the vendor form at the branch office',
      '## Instructions',
      '## Stop conditions',
      '- The form amount differs from the ticket.',
      '## Risks',
      '[raised in deliberation] money: Amount moves funds',
      '## Expected result',
      '## Confirmations',
      '- [ ] Photo ID matches the name on the form',
      '## Report back',
      '- What was done',
      '## Authorization',
      'It is not an authorization',
      '## Note for the host (re-assignment)',
      '"risk_refs"', // unknown action fields stay visible as JSON
    ]) {
      expect(a.manifest).toContain(needle);
    }
    // No variable state in the manifest.
    expect(a.manifest).not.toContain('overdue');
    expect(a.manifest).not.toContain('receipt');
  });

  it('renders the three risk states distinctly and never as low risk', () => {
    const empty = renderManifest({ ...input, risk_notes: [] }, action, 'd');
    expect(empty.manifest).toContain('recorded no risk notes');
    expect(empty.manifest).toContain('does not mean the task is low-risk');
    const unassessed = renderManifest(
      { ...input, risk_notes: [{ category: 'identity', detail: 'Not checked', source: 'unassessed' }] },
      action, 'd',
    );
    expect(unassessed.manifest).toContain('[UNASSESSED — not yet evaluated] identity: Not checked');
    const host = renderManifest(
      { ...input, risk_notes: [{ category: 'access', detail: 'Needs a badge', source: 'host' }] },
      action, 'd',
    );
    expect(host.manifest).toContain('[noted by the host] access: Needs a badge');
  });
});

describe('HIL tools wiring (slice 3)', () => {
  it('create → manifest → linked receipt → close → status, end to end', async () => {
    const { call } = setup();
    const { handoff_id, action_key, created } = await handoffWithAssignment(call);
    expect(created.manifest).toContain('# Human Task Manifest');
    expect(created.manifest).toContain(created.manifest_digest);

    // Default status: no manifest text anywhere.
    const plain = (await call('handoff_status', { handoff_id })) as {
      assignments: { manifest?: string }[];
    };
    expect(plain.assignments).toHaveLength(1);
    expect(plain.assignments[0].manifest).toBeUndefined();

    // include_manifests returns the stored text verbatim.
    const withM = (await call('handoff_status', { handoff_id, include_manifests: true })) as {
      assignments: { manifest?: string }[];
    };
    expect(withM.assignments[0].manifest).toBe(created.manifest);

    await call('report_receipt', {
      handoff_id,
      receipt_id: 'rc-1',
      action_key,
      attempt_id: 'att-1',
      host: 'ops-host',
      at: '2026-10-24T03:00:00Z',
      outcome: 'succeeded',
      evidence: [],
      assignment_id: 'as-1',
      human_source: { via: 'human_feedback', confirmations_completed: true },
    });
    const view = (await call('close_human_assignment', {
      handoff_id,
      assignment_id: 'as-1',
      closure_id: 'cl-1',
      by: 'ops-host',
      at: '2026-10-24T04:00:00Z',
      reason: 'completed',
    })) as { record: { assignment_id: string }; projection: { status: string; receipts: unknown[] } };
    expect(view.record.assignment_id).toBe('as-1');
    expect(view.projection.status).toBe('closed');
    expect(view.projection.receipts).toHaveLength(1);
  });

  it('stored manifest survives a restart byte-for-byte (never re-rendered)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-hil3-'));
    const logPath = join(dir, 'handoff.jsonl');
    const jobs = new Map([['job-hil3', finishedJob()]]);
    const events: unknown[] = [];
    const store = new HandoffStore({
      appendEvent: (e) => {
        events.push(structuredClone(e));
        writeFileSync(logPath, JSON.stringify(e) + '\n', { flag: 'a' });
      },
    });
    const tools = buildHandoffTools(store, (id) => jobs.get(id));
    const call = (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.definition.name === name)!.handler(args);
    const { handoff_id, created } = await handoffWithAssignment(call);
    expect(events.length).toBeGreaterThan(0);

    const text = (await import('node:fs')).readFileSync(logPath, 'utf-8');
    const replayed = HandoffStore.fromEvents(
      text.trim().split('\n').map((l) => JSON.parse(l)),
    );
    const status = replayed.status(handoff_id, { includeManifests: true });
    expect(status.assignments[0].manifest).toBe(created.manifest);
  });
});
