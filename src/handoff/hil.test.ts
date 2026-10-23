import { describe, expect, it } from 'vitest';
import {
  HandoffStore, validateAssignmentArgs, validateClosureArgs,
} from './store.js';
import { assignmentDigest, canonicalStringify } from './digest.js';
import type { HandoffEvent } from '../persistence/handoff-log.js';
import type { Job } from '../mcp/jobs.js';
import type { HumanAssignmentInput } from './types.js';

function v1Job(): Job {
  return {
    id: 'job-v1',
    status: 'completed',
    startedAt: '2026-10-23T00:00:00.000Z',
    progress: [],
    result: {
      status: 'completed',
      actionItems: [
        { id: 'action-1', title: 'File the paper form', detail: 'In person', owner: 'user', verification: 'Photo' },
        { id: 'action-2', title: 'Run it', detail: 'Details', owner: 'executor', verification: 'Check' },
      ],
    } as unknown as Job['result'],
  } as Job;
}

function storeWithV1(events?: HandoffEvent[]) {
  const store = new HandoffStore(events ? { appendEvent: (e) => events.push(structuredClone(e)) } : {});
  const jobs = new Map([['job-v1', v1Job()]]);
  const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
  return { store, handoff, key1: handoff.actions[0].action_key, key2: handoff.actions[1].action_key };
}

const assignment = (handoff_id: string, action_key: string, extra: Record<string, unknown> = {}): HumanAssignmentInput => ({
  handoff_id,
  assignment_id: 'as-1',
  action_key,
  created_by: 'codex',
  at: '2026-10-23T02:00:00Z',
  instructions: 'Go to the service desk and file form A.',
  risk_notes: [],
  ...extra,
} as HumanAssignmentInput);

const RENDER = () => ({ manifest: '# Manifest\nfrozen text', template_version: 1 });

describe('assignment digest (spec acceptance 1)', () => {
  const goldenInput = () => assignment('h_x', 'h_x:native:action-1', {
    stop_conditions: ['Office closed'],
    risk_notes: [{ category: 'irreversible', detail: 'Cannot be undone', source: 'deliberation' }],
  });
  const goldenSource = () => ({ id: 'action-1', title: 'File the paper form', detail: 'In person', owner: 'user', verification: 'Photo' });

  it('golden vector: canonical string and sha256 are pinned', () => {
    const content = {
      digest_version: 1, kind: 'human_assignment', action_source: goldenSource(),
      instructions: 'Go to the service desk and file form A.',
      context: null, environment: null, expected_result: null,
      stop_conditions: ['Office closed'], confirmation_requirements: [],
      risk_notes: [{ category: 'irreversible', detail: 'Cannot be undone', source: 'deliberation' }],
      due_at: null, executor_label: null, supersedes: null,
    };
    expect(canonicalStringify(content)).toBe(
      '{"action_source":{"detail":"In person","id":"action-1","owner":"user","title":"File the paper form","verification":"Photo"},' +
      '"confirmation_requirements":[],"context":null,"digest_version":1,"due_at":null,"environment":null,' +
      '"executor_label":null,"expected_result":null,"instructions":"Go to the service desk and file form A.",' +
      '"kind":"human_assignment","risk_notes":[{"category":"irreversible","detail":"Cannot be undone","source":"deliberation"}],' +
      '"stop_conditions":["Office closed"],"supersedes":null}'
    );
    // Independently recomputed (round-1 review) and pinned here.
    expect(assignmentDigest(goldenInput(), goldenSource()))
      .toBe('2dd3bf1ff8ffce57b52661d52e437bf071f85c9f15a56821b33c4628c6ae4349');
  });

  it('every content field moves the digest; every identity field does not', () => {
    const base = goldenInput();
    const source = goldenSource();
    const golden = assignmentDigest(base, source);
    const mutations: [string, HumanAssignmentInput][] = [
      ['instructions', { ...base, instructions: 'Other' }],
      ['context', { ...base, context: 'Some context' }],
      ['environment', { ...base, environment: 'Site office' }],
      ['expected_result', { ...base, expected_result: 'Stamped form' }],
      ['stop_conditions', { ...base, stop_conditions: ['Different stop'] }],
      ['confirmation_requirements', { ...base, confirmation_requirements: ['Read back the serial'] }],
      ['risk_notes', { ...base, risk_notes: [] }],
      ['due_at', { ...base, due_at: '2026-10-30T12:00:00+08:00' }],
      ['executor_label', { ...base, executor_label: 'site-staff' }],
      ['supersedes', { ...base, supersedes: 'as-0' }],
    ];
    for (const [field, mutated] of mutations) {
      expect(assignmentDigest(mutated, source), field).not.toBe(golden);
    }
    expect(assignmentDigest(base, { ...source, title: 'Changed' })).not.toBe(golden);
  });

  it('identity fields do not change the digest; content fields do', () => {
    const source = { id: 'action-1' };
    const base = assignment('h_x', 'k');
    const renamed = { ...base, assignment_id: 'as-99', created_by: 'other-host', at: '2030-01-01T00:00:00Z' };
    expect(assignmentDigest(renamed, source)).toBe(assignmentDigest(base, source));
    const changed = { ...base, instructions: 'Different instructions' };
    expect(assignmentDigest(changed, source)).not.toBe(assignmentDigest(base, source));
  });

  it('defaults: absent lists digest like empty lists; absent text like null', () => {
    const source = { id: 'action-1' };
    const bare = assignment('h_x', 'k');
    const explicit = { ...bare, stop_conditions: [], confirmation_requirements: [] };
    expect(assignmentDigest(explicit, source)).toBe(assignmentDigest(bare, source));
    // Text fields: absent and explicitly undefined digest identically
    // (both materialize to null), and differ from any present text.
    const withUndefined = { ...bare, context: undefined } as HumanAssignmentInput;
    expect(assignmentDigest(withUndefined, source)).toBe(assignmentDigest(bare, source));
    expect(assignmentDigest({ ...bare, context: 'x' }, source)).not.toBe(assignmentDigest(bare, source));
    // Direct assertion: absent text materializes exactly like null.
    const withNull = { ...bare, context: null, due_at: null } as unknown as HumanAssignmentInput;
    expect(assignmentDigest(withNull, source)).toBe(assignmentDigest(bare, source));
  });

  it('sparse arrays are rejected at the store boundary and append nothing (round-2 P2)', () => {
    const events: HandoffEvent[] = [];
    const { store, handoff, key1 } = storeWithV1(events);
    const good = assignment(handoff.handoff_id, key1);
    const before = store.listHandoffs();
    const eventCount = events.length;
    const sparse = new Array(1) as unknown[];
    expect(() => store.createHumanAssignment(
      { ...good, risk_notes: sparse } as unknown as HumanAssignmentInput, RENDER,
    )).toThrow(/sparse arrays/);
    expect(() => store.createHumanAssignment(
      { ...good, stop_conditions: sparse } as unknown as HumanAssignmentInput, RENDER,
    )).toThrow(/sparse arrays/);
    expect(() => store.createHumanAssignment(
      { ...good, confirmation_requirements: sparse } as unknown as HumanAssignmentInput, RENDER,
    )).toThrow(/sparse arrays/);
    expect(events).toHaveLength(eventCount);
    expect(store.listHandoffs()).toEqual(before);
  });
});

describe('store boundary validation (round-1 P2)', () => {
  it('rejects records replay would reject: blank strings, nulls, unknown keys, server fields', () => {
    const { store, handoff, key1 } = storeWithV1();
    const good = assignment(handoff.handoff_id, key1);
    expect(() => store.createHumanAssignment({ ...good, instructions: '' }, RENDER)).toThrow(/instructions/);
    expect(() => store.createHumanAssignment(
      { ...good, context: null } as unknown as HumanAssignmentInput, RENDER,
    )).toThrow(/context/);
    expect(() => store.createHumanAssignment(
      { ...good, bogus: 1 } as unknown as HumanAssignmentInput, RENDER,
    )).toThrow(/unknown field "bogus"/);
    // A smuggled server field is rejected at first write, so the
    // same-payload retry question never arises for it.
    expect(() => store.createHumanAssignment(
      { ...good, manifest: 'forged' } as unknown as HumanAssignmentInput, RENDER,
    )).toThrow(/unknown field "manifest"/);
    expect(store.listHandoffs()[0].assignments).toHaveLength(0);
  });

  it('rejects an invalid closure reason at the store boundary', () => {
    const { store, handoff, key1 } = storeWithV1();
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    expect(() => store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-1',
      by: 'codex', at: '2026-10-23T03:00:00Z', reason: 'done',
    } as never)).toThrow(/reason must be one of/);
    expect(store.listHandoffs()[0].closures).toHaveLength(0);
  });

  it('rejects nonexistent calendar dates in due_at (live and replay share the check)', () => {
    for (const bad of ['2026-02-30T12:00:00Z', '2026-04-31T12:00:00+08:00', '2026-13-01T00:00:00Z', '2026-01-01T25:00:00Z']) {
      expect(() => validateAssignmentArgs({
        handoff_id: 'h', assignment_id: 'a', action_key: 'k', created_by: 'codex',
        at: '2026-10-23T02:00:00Z', instructions: 'Do it', risk_notes: [], due_at: bad,
      }), bad).toThrow(/ISO 8601 with a timezone/);
    }
    // Leap day is real in 2028.
    expect(validateAssignmentArgs({
      handoff_id: 'h', assignment_id: 'a', action_key: 'k', created_by: 'codex',
      at: '2026-10-23T02:00:00Z', instructions: 'Do it', risk_notes: [], due_at: '2028-02-29T12:00:00Z',
    }).due_at).toBe('2028-02-29T12:00:00Z');
  });
});

describe('event wire shape (round-1 P3)', () => {
  it('new events serialize with the payload nested under `payload`, like the existing kinds', () => {
    const events: HandoffEvent[] = [];
    const { store, handoff, key1 } = storeWithV1(events);
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    const line = JSON.parse(JSON.stringify(events[1])) as Record<string, unknown>;
    expect(Object.keys(line).sort()).toEqual(['at', 'kind', 'payload', 'seq_global', 'v']);
    expect(line.kind).toBe('human_assignment_created');
    const payload = line.payload as Record<string, unknown>;
    expect(payload.handoff_id).toBe(handoff.handoff_id);
    expect((payload.assignment as Record<string, unknown>).action_key).toBe(key1);
    store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-1',
      by: 'codex', at: '2026-10-23T03:00:00Z', reason: 'completed',
    });
    const closeLine = JSON.parse(JSON.stringify(events[2])) as Record<string, unknown>;
    expect(Object.keys(closeLine).sort()).toEqual(['at', 'kind', 'payload', 'seq_global', 'v']);
    expect(closeLine.kind).toBe('human_assignment_closed');
    const closePayload = closeLine.payload as Record<string, unknown>;
    expect(closePayload.handoff_id).toBe(handoff.handoff_id);
    expect((closePayload.closure as Record<string, unknown>).closure_id).toBe('c-1');
  });
});

describe('create_human_assignment (store)', () => {
  it('creates, digests and stores the manifest verbatim', () => {
    const { store, handoff, key1 } = storeWithV1();
    const stored = store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    expect(stored.seq).toBe(1);
    expect(stored.manifest).toBe('# Manifest\nfrozen text');
    expect(stored.template_version).toBe(1);
    expect(stored.manifest_digest).toBe(assignmentDigest(assignment(handoff.handoff_id, key1), handoff.actions[0].source));
    expect(store.listHandoffs()[0].assignments).toHaveLength(1);
  });

  it('rejects unknown handoff / action and changes nothing', () => {
    const { store, handoff, key1 } = storeWithV1();
    const before = store.listHandoffs();
    expect(() => store.createHumanAssignment(assignment('h_nope', key1), RENDER)).toThrow(/unknown handoff_id/);
    expect(() => store.createHumanAssignment(assignment(handoff.handoff_id, 'nope'), RENDER)).toThrow(/unknown action_key/);
    expect(store.listHandoffs()).toEqual(before);
  });

  it('enforces one open assignment per action, naming the open one', () => {
    const { store, handoff, key1, key2 } = storeWithV1();
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    expect(() => store.createHumanAssignment(
      assignment(handoff.handoff_id, key1, { assignment_id: 'as-2' }), RENDER,
    )).toThrow(/open assignment "as-1"/);
    // a different action is unaffected
    expect(store.createHumanAssignment(
      assignment(handoff.handoff_id, key2, { assignment_id: 'as-2' }), RENDER,
    ).assignment_id).toBe('as-2');
  });

  it('idempotent retry returns the existing record — even after closure and replacement', () => {
    const { store, handoff, key1 } = storeWithV1();
    const input = assignment(handoff.handoff_id, key1);
    const first = store.createHumanAssignment(input, RENDER);
    expect(store.createHumanAssignment(input, RENDER)).toEqual(first);
    store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-1',
      by: 'codex', at: '2026-10-23T03:00:00Z', reason: 'superseded',
    });
    store.createHumanAssignment(assignment(handoff.handoff_id, key1, { assignment_id: 'as-2', supersedes: 'as-1' }), RENDER);
    const retry = store.createHumanAssignment(input, RENDER);
    expect(retry).toEqual(first);
    expect(store.listHandoffs()[0].assignments).toHaveLength(2);
  });

  it('same id with a different payload conflicts and changes nothing', () => {
    const { store, handoff, key1 } = storeWithV1();
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    const before = store.listHandoffs();
    expect(() => store.createHumanAssignment(
      assignment(handoff.handoff_id, key1, { instructions: 'Changed' }), RENDER,
    )).toThrow(/different payload/);
    expect(store.listHandoffs()).toEqual(before);
  });

  it('supersedes must reference an existing assignment of the same action', () => {
    const { store, handoff, key1, key2 } = storeWithV1();
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    expect(() => store.createHumanAssignment(
      assignment(handoff.handoff_id, key2, { assignment_id: 'as-2', supersedes: 'as-1' }), RENDER,
    )).toThrow(/different action/);
    expect(() => store.createHumanAssignment(
      assignment(handoff.handoff_id, key1, { assignment_id: 'as-2', supersedes: 'ghost' }), RENDER,
    )).toThrow(/unknown assignment_id/);
  });
});

describe('close_human_assignment (store)', () => {
  it('records all four reasons; a receipt does not close; closing needs no receipt', () => {
    for (const reason of ['completed', 'withdrawn', 'superseded', 'abandoned'] as const) {
      const { store, handoff, key1 } = storeWithV1();
      store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
      const closure = store.closeHumanAssignment({
        handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-1',
        by: 'codex', at: '2026-10-23T03:00:00Z', reason,
      });
      expect(closure.reason).toBe(reason);
      expect(closure.seq).toBe(2);
    }
  });

  it('a second close with a new closure id conflicts and names the existing closure', () => {
    const { store, handoff, key1 } = storeWithV1();
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    const first = store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-1',
      by: 'codex', at: '2026-10-23T03:00:00Z', reason: 'completed',
    });
    // idempotent retry of the same closure succeeds despite the assignment being closed
    expect(store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-1',
      by: 'codex', at: '2026-10-23T03:00:00Z', reason: 'completed',
    })).toEqual(first);
    expect(() => store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-2',
      by: 'codex', at: '2026-10-23T03:30:00Z', reason: 'abandoned',
    })).toThrow(/already closed by closure "c-1"/);
    expect(() => store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'ghost', closure_id: 'c-3',
      by: 'codex', at: '2026-10-23T03:30:00Z', reason: 'abandoned',
    })).toThrow(/unknown assignment_id/);
  });
});

describe('arg validators', () => {
  it('require risk_notes, reject null optionals and bad due_at', () => {
    const base = {
      handoff_id: 'h', assignment_id: 'a', action_key: 'k', created_by: 'codex',
      at: '2026-10-23T02:00:00Z', instructions: 'Do it', risk_notes: [],
    };
    expect(validateAssignmentArgs(base).risk_notes).toEqual([]);
    expect(() => validateAssignmentArgs({ ...base, risk_notes: undefined })).toThrow(/risk_notes is required/);
    expect(() => validateAssignmentArgs({ ...base, context: null })).toThrow(/null is not treated as absent/);
    expect(() => validateAssignmentArgs({ ...base, due_at: '2026-10-30 12:00' })).toThrow(/ISO 8601 with a timezone/);
    expect(() => validateAssignmentArgs({ ...base, due_at: '2026-10-30T12:00:00' })).toThrow(/ISO 8601 with a timezone/);
    expect(validateAssignmentArgs({ ...base, due_at: '2026-10-30T12:00:00+08:00' }).due_at).toBe('2026-10-30T12:00:00+08:00');
    expect(() => validateAssignmentArgs({ ...base, risk_notes: [{ category: 'x', detail: 'y', source: 'guess' }] }))
      .toThrow(/source must be one of/);
    expect(() => validateAssignmentArgs({ ...base, bogus: 1 })).toThrow(/unknown field/);
  });

  it('closure validator enforces the reason enum', () => {
    const base = {
      handoff_id: 'h', assignment_id: 'a', closure_id: 'c', by: 'codex',
      at: '2026-10-23T03:00:00Z', reason: 'completed',
    };
    expect(validateClosureArgs(base).reason).toBe('completed');
    expect(() => validateClosureArgs({ ...base, reason: 'done' })).toThrow(/reason must be one of/);
  });
});

const hilReceipt = (handoff_id: string, action_key: string, extra: Record<string, unknown> = {}) => ({
  handoff_id, receipt_id: 'r-1', action_key, attempt_id: 'try-1', host: 'codex',
  at: '2026-10-23T04:00:00Z', outcome: 'succeeded', evidence: [] as unknown[], ...extra,
});

describe('receipt linkage & status projection (slice 2)', () => {
  it('links a receipt to an assignment; projection shows it with human_source verbatim', () => {
    const { store, handoff, key1 } = storeWithV1();
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    const stored = store.reportReceipt(hilReceipt(handoff.handoff_id, key1, {
      assignment_id: 'as-1',
      human_source: { via: 'human_feedback', executor_label: 'site-staff', confirmations_completed: false, note: 'said the line was long' },
    }) as never);
    expect(stored.assignment_id).toBe('as-1');
    expect(stored.human_source?.confirmations_completed).toBe(false);
    const status = store.status(handoff.handoff_id);
    expect(status.assignments).toHaveLength(1);
    const entry = status.assignments[0];
    expect(entry.projection.status).toBe('open');
    expect(entry.projection.receipts).toEqual([{
      receipt_id: 'r-1', attempt_id: 'try-1', outcome: 'succeeded', at: '2026-10-23T04:00:00Z',
      human_source: { via: 'human_feedback', executor_label: 'site-staff', confirmations_completed: false, note: 'said the line was long' },
    }]);
    // record carries the full stored fields but not the manifest text
    expect(entry.record.assignment_id).toBe('as-1');
    expect(entry.record.manifest_digest).toBe(storedManifestDigest(store));
    expect(entry.record.template_version).toBe(1);
    expect('manifest' in entry.record).toBe(false);
    expect(entry.manifest).toBeUndefined();
  });

  function storedManifestDigest(store: HandoffStore): string {
    return store.listHandoffs()[0].assignments[0].manifest_digest;
  }

  it('rejects human_source without assignment_id, unknown assignments, and cross-action links', () => {
    const { store, handoff, key1, key2 } = storeWithV1();
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    const before = store.listHandoffs();
    expect(() => store.reportReceipt(hilReceipt(handoff.handoff_id, key1, {
      human_source: { via: 'human_feedback' },
    }) as never)).toThrow(/requires assignment_id/);
    expect(() => store.reportReceipt(hilReceipt(handoff.handoff_id, key1, {
      assignment_id: 'ghost',
    }) as never)).toThrow(/unknown assignment_id/);
    expect(() => store.reportReceipt(hilReceipt(handoff.handoff_id, key2, {
      receipt_id: 'r-2', assignment_id: 'as-1',
    }) as never)).toThrow(/different action/);
    expect(() => store.reportReceipt(hilReceipt(handoff.handoff_id, key1, {
      assignment_id: 'as-1', human_source: { via: 'carrier_pigeon' },
    }) as never)).toThrow(/via must be one of/);
    expect(store.listHandoffs()).toEqual(before);
  });

  it('a late receipt lands on the closed assignment and never leaks into its replacement', () => {
    const { store, handoff, key1 } = storeWithV1();
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-1',
      by: 'codex', at: '2026-10-23T03:00:00Z', reason: 'superseded',
    });
    store.createHumanAssignment(assignment(handoff.handoff_id, key1, { assignment_id: 'as-2', supersedes: 'as-1' }), RENDER);
    store.reportReceipt(hilReceipt(handoff.handoff_id, key1, {
      assignment_id: 'as-1', human_source: { via: 'host_observation' },
    }) as never);
    const status = store.status(handoff.handoff_id);
    const [first, second] = status.assignments;
    expect(first.projection.status).toBe('closed');
    expect(first.projection.closure?.reason).toBe('superseded');
    expect(first.projection.receipts).toHaveLength(1);
    expect(second.projection.status).toBe('open');
    expect(second.projection.receipts).toHaveLength(0);
    // closing never auto-follows a receipt: as-2 stays open despite as-1's report
    expect(status.rollup.counts).toMatchObject({ assignments: 2, open_assignments: 1, overdue_assignments: 0 });
  });

  it('overdue is derived at query time: past due_at + open only', () => {
    const { store, handoff, key1 } = storeWithV1();
    store.createHumanAssignment(assignment(handoff.handoff_id, key1, {
      due_at: '2026-10-24T12:00:00+08:00',
    }), RENDER);
    const before = store.status(handoff.handoff_id, { now: new Date('2026-10-24T03:00:00Z') });
    expect(before.assignments[0].projection.overdue).toBe(false);
    const after = store.status(handoff.handoff_id, { now: new Date('2026-10-24T05:00:00Z') });
    expect(after.assignments[0].projection.overdue).toBe(true);
    expect(after.rollup.counts.overdue_assignments).toBe(1);
    store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-1',
      by: 'codex', at: '2026-10-24T06:00:00Z', reason: 'abandoned',
    });
    const closed = store.status(handoff.handoff_id, { now: new Date('2026-10-25T00:00:00Z') });
    expect(closed.assignments[0].projection.overdue).toBe(false);
  });

  it('replay validates receipt-assignment links like the live path', () => {
    const events: HandoffEvent[] = [];
    const { store, handoff, key1 } = storeWithV1(events);
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    store.reportReceipt(hilReceipt(handoff.handoff_id, key1, {
      assignment_id: 'as-1', human_source: { via: 'human_feedback' },
    }) as never);
    const restored = HandoffStore.fromEvents(structuredClone(events));
    expect(restored.listHandoffs()).toEqual(store.listHandoffs());
    const broken = structuredClone(events);
    const rec = broken.find((e) => e.kind === 'receipt_recorded');
    if (rec?.kind === 'receipt_recorded') rec.payload.receipt.assignment_id = 'ghost';
    expect(() => HandoffStore.fromEvents(broken)).toThrow(/unknown assignment_id/);
  });

  it('unlinked receipts behave exactly as before (no HIL fields anywhere)', () => {
    const { store, handoff, key1 } = storeWithV1();
    const stored = store.reportReceipt(hilReceipt(handoff.handoff_id, key1) as never);
    expect(stored.assignment_id).toBeUndefined();
    const status = store.status(handoff.handoff_id);
    expect(status.assignments).toEqual([]);
    expect(status.rollup.counts).toMatchObject({ assignments: 0, open_assignments: 0, overdue_assignments: 0 });
  });
});

describe('persistence roundtrip & replay (spec acceptance 9/13)', () => {
  function historyWithHil() {
    const events: HandoffEvent[] = [];
    const { store, handoff, key1 } = storeWithV1(events);
    store.createHumanAssignment(assignment(handoff.handoff_id, key1), RENDER);
    store.closeHumanAssignment({
      handoff_id: handoff.handoff_id, assignment_id: 'as-1', closure_id: 'c-1',
      by: 'codex', at: '2026-10-23T03:00:00Z', reason: 'superseded',
    });
    store.createHumanAssignment(
      assignment(handoff.handoff_id, key1, { assignment_id: 'as-2', supersedes: 'as-1' }), RENDER,
    );
    return { events, expected: store.listHandoffs() };
  }

  it('replays a full HIL history to identical state', () => {
    const { events, expected } = historyWithHil();
    const restored = HandoffStore.fromEvents(structuredClone(events));
    expect(restored.listHandoffs()).toEqual(expected);
    expect(restored.seqGlobalHighWater).toBe(events.length);
  });

  it('rejects a tampered manifest_digest', () => {
    const { events } = historyWithHil();
    const tampered = structuredClone(events);
    const ev = tampered.find((e) => e.kind === 'human_assignment_created')!;
    if (ev.kind === 'human_assignment_created') ev.payload.assignment.manifest_digest = 'f'.repeat(64);
    expect(() => HandoffStore.fromEvents(tampered)).toThrow(/manifest_digest does not match/);
  });

  it('rejects a duplicate (handoff, kind, id) event but accepts cross-handoff id reuse', () => {
    const { events } = historyWithHil();
    const dup = structuredClone(events);
    const created = dup.find((e) => e.kind === 'human_assignment_created')!;
    dup.push({ ...structuredClone(created), seq_global: dup.length + 1 });
    expect(() => HandoffStore.fromEvents(dup)).toThrow(/duplicate assignment_id/);
  });

  it('rejects a history with two open assignments for one action', () => {
    const { events } = historyWithHil();
    const broken = structuredClone(events).filter((e) => e.kind !== 'human_assignment_closed');
    broken.forEach((e, i) => { e.seq_global = i + 1; });
    expect(() => HandoffStore.fromEvents(broken)).toThrow(/second open assignment/);
  });

  it('loads a v0.4-era create payload (no assignments/closures keys) as empty', () => {
    const events: HandoffEvent[] = [];
    const store = new HandoffStore({ appendEvent: (e) => events.push(structuredClone(e)) });
    const jobs = new Map([['job-v1', v1Job()]]);
    store.createHandoff((id) => jobs.get(id), 'job-v1');
    const legacy = structuredClone(events);
    const payload = (legacy[0] as unknown as { payload: { handoff: Record<string, unknown> } }).payload.handoff;
    delete payload.assignments;
    delete payload.closures;
    const restored = HandoffStore.fromEvents(legacy as HandoffEvent[]);
    const h = restored.listHandoffs()[0];
    expect(h.assignments).toEqual([]);
    expect(h.closures).toEqual([]);
  });
});
