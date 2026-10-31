import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HandoffStore, snapshotFromJob } from './store.js';
import { canonicalStringify, snapshotDigest } from './digest.js';
import { buildHandoffTools, HANDOFF_TOOL_DEFINITIONS } from './tools.js';
import type { Job } from '../mcp/jobs.js';
import type { DecisionSnapshot } from './types.js';

function v1Job(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-v1',
    status: 'completed',
    startedAt: '2026-10-22T00:00:00.000Z',
    progress: [],
    result: {
      status: 'completed',
      actionItems: [
        { id: 'action-1', title: 'Do it', detail: 'Details', owner: 'executor', verification: 'Check' },
        { id: 'action-2', title: 'Write it', detail: 'More', owner: 'user', verification: 'Read' },
      ],
    } as unknown as Job['result'],
    ...overrides,
  } as Job;
}

function v2Job(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-v2',
    status: 'partial',
    startedAt: '2026-10-22T00:00:00.000Z',
    progress: [],
    resultV2: {
      status: 'deadlock',
      action_items: [],
    } as unknown as Job['resultV2'],
    ...overrides,
  } as Job;
}

function storeWithV1() {
  const store = new HandoffStore();
  const jobs = new Map([['job-v1', v1Job()]]);
  const handoff = store.createHandoff((id) => jobs.get(id), 'job-v1');
  return { store, handoff, key1: handoff.actions[0].action_key, key2: handoff.actions[1].action_key };
}

const disp = (handoff_id: string, action_key: string, extra: Record<string, unknown> = {}) => ({
  handoff_id, disposition_id: 'd-1', action_key, disposition: 'accepted', host: 'codex', at: '2026-10-22T01:00:00Z', ...extra,
});
const receipt = (handoff_id: string, action_key: string, extra: Record<string, unknown> = {}) => ({
  handoff_id, receipt_id: 'r-1', action_key, attempt_id: 'a-1', host: 'codex', at: '2026-10-22T02:00:00Z',
  outcome: 'succeeded', evidence: [] as unknown[], ...extra,
});

describe('snapshot & digest (acceptance 1)', () => {
  it('golden vector: a fixed snapshot digests to the pinned sha256', () => {
    const snapshot: DecisionSnapshot = {
      digest_version: 1, protocol: 'v1', native_status: 'completed',
      actions: [{ id: 'action-1', title: 'Do it', detail: 'Details', owner: 'executor', verification: 'Check' }],
    };
    expect(canonicalStringify(snapshot)).toBe(
      '{"actions":[{"detail":"Details","id":"action-1","owner":"executor","title":"Do it","verification":"Check"}],"digest_version":1,"native_status":"completed","protocol":"v1"}'
    );
    expect(snapshotDigest(snapshot)).toBe('9ab569257e2f4ea64d48faf74e661cf454e80a48bc117cfdba776a2564eb3260');
  });

  it('creates a handoff from a v1 job: verbatim actions, native keys, stable digest', () => {
    const { handoff } = storeWithV1();
    expect(handoff.snapshot.protocol).toBe('v1');
    expect(handoff.snapshot.native_status).toBe('completed');
    expect(handoff.snapshot.actions).toEqual([
      { id: 'action-1', title: 'Do it', detail: 'Details', owner: 'executor', verification: 'Check' },
      { id: 'action-2', title: 'Write it', detail: 'More', owner: 'user', verification: 'Read' },
    ]);
    expect(handoff.actions.map((a) => a.action_key)).toEqual([
      `${handoff.handoff_id}:native:action-1`,
      `${handoff.handoff_id}:native:action-2`,
    ]);
    expect(handoff.digest).toBe(snapshotDigest(handoff.snapshot));
    expect(handoff.actions.every((a) => !a.host_added)).toBe(true);
  });

  it('creates a handoff from a v2 deadlock job (native status preserved, empty actions)', () => {
    const store = new HandoffStore();
    const job = v2Job();
    const h = store.createHandoff(() => job, 'job-v2');
    expect(h.snapshot).toMatchObject({ protocol: 'v2', native_status: 'deadlock', actions: [] });
  });

  it('one handoff per job, and repeat creation survives job eviction', () => {
    const store = new HandoffStore();
    const job = v1Job();
    let alive: Job | undefined = job;
    const first = store.createHandoff(() => alive, 'job-v1');
    alive = undefined; // evicted
    const second = store.createHandoff(() => alive, 'job-v1');
    expect(second.handoff_id).toBe(first.handoff_id);
    expect(second).toEqual(first);
  });

  it('the snapshot is frozen against later mutation of the job result', () => {
    const store = new HandoffStore();
    const job = v1Job();
    const h = store.createHandoff(() => job, 'job-v1');
    (job.result as unknown as { actionItems: { title: string }[] }).actionItems[0].title = 'MUTATED';
    expect(store.status(h.handoff_id).handoff.snapshot.actions[0].title).toBe('Do it');
  });
});

describe('eligibility (acceptance 2)', () => {
  it('rejects running/timeout/failed jobs without results; accepts the job once its result lands', () => {
    const store = new HandoffStore();
    const running = v1Job({ id: 'job-r', status: 'running', result: undefined });
    expect(() => store.createHandoff(() => running, 'job-r')).toThrow(/no materialized result yet \(status: running\)/);
    expect(() => store.createHandoff(() => undefined, 'job-r')).toThrow(/unknown job_id/);
    const landed = v1Job({ id: 'job-r', status: 'completed' });
    expect(store.createHandoff(() => landed, 'job-r').job_id).toBe('job-r');
    expect(() => snapshotFromJob(v1Job({ result: undefined, resultV2: undefined, status: 'failed' }))).toThrow(/no materialized result/);
  });
});

describe('dispositions (acceptance 3)', () => {
  it('records all four kinds; current is the latest by seq; historical replays are no-ops', () => {
    const { store, handoff, key1 } = storeWithV1();
    const hid = handoff.handoff_id;
    store.reportDisposition(disp(hid, key1) as never);
    store.reportDisposition(disp(hid, key1, { disposition_id: 'd-2', disposition: 'deferred' }) as never);
    const before = store.status(hid);
    expect(before.rollup.per_action[0].current_disposition).toBe('deferred');
    // replay the HISTORICAL first disposition: no-op
    const replayed = store.reportDisposition(disp(hid, key1) as never);
    expect(replayed.seq).toBe(1);
    expect(store.status(hid)).toEqual(before);
    for (const kind of ['declined', 'needs_human'] as const) {
      store.reportDisposition(disp(hid, key1, { disposition_id: `d-${kind}`, disposition: kind }) as never);
    }
    expect(store.status(hid).rollup.per_action[0].current_disposition).toBe('needs_human');
  });

  it('rejects unknown actions and conflicting id reuse without changing state', () => {
    const { store, handoff, key1 } = storeWithV1();
    const hid = handoff.handoff_id;
    store.reportDisposition(disp(hid, key1) as never);
    const before = store.status(hid);
    expect(() => store.reportDisposition(disp(hid, `${hid}:native:ghost`) as never)).toThrow(/unknown action_key/);
    expect(() => store.reportDisposition(disp(hid, key1, { note: 'changed' }) as never)).toThrow(/different payload/);
    expect(() => store.reportDisposition(disp('h_nope', key1) as never)).toThrow(/unknown handoff_id/);
    expect(store.status(hid)).toEqual(before);
  });
});

describe('receipts (acceptance 4)', () => {
  it('records, replays idempotently (incl. historical), and rejects conflicts/attempt reuse/digest mismatch', () => {
    const { store, handoff, key1, key2 } = storeWithV1();
    const hid = handoff.handoff_id;
    const r1 = store.reportReceipt(receipt(hid, key1, { package_digest: handoff.digest }) as never);
    expect(r1.seq).toBe(1);
    store.reportReceipt(receipt(hid, key2, { receipt_id: 'r-2' }) as never);
    const before = store.status(hid);
    // historical replay of r-1 is a no-op
    expect(store.reportReceipt(receipt(hid, key1, { package_digest: handoff.digest }) as never).seq).toBe(1);
    expect(store.status(hid)).toEqual(before);
    // conflicts and clashes change nothing
    expect(() => store.reportReceipt(receipt(hid, key1, { outcome: 'failed' }) as never)).toThrow(/different payload/);
    expect(() => store.reportReceipt(receipt(hid, key1, { receipt_id: 'r-3' }) as never)).toThrow(/attempt_id .* already has a receipt/);
    expect(() => store.reportReceipt(receipt(hid, key1, { receipt_id: 'r-4', attempt_id: 'a-9', package_digest: 'deadbeef' }) as never))
      .toThrow(/package_digest does not match/);
    expect(store.status(hid)).toEqual(before);
  });

  it('receipt ids are scoped per handoff (the same id may be reused in another handoff)', () => {
    const store = new HandoffStore();
    const jobs = new Map([['job-v1', v1Job()], ['job-v2', v2Job({
      resultV2: { status: 'completed', action_items: [{ id: 'x', text: 'T', owner: 'o', risk_refs: [] }] } as unknown as Job['resultV2'],
    })]]);
    const h1 = store.createHandoff((id) => jobs.get(id), 'job-v1');
    const h2 = store.createHandoff((id) => jobs.get(id), 'job-v2');
    store.reportReceipt(receipt(h1.handoff_id, h1.actions[0].action_key) as never);
    expect(() => store.reportReceipt(receipt(h2.handoff_id, h2.actions[0].action_key) as never)).not.toThrow();
  });
});

describe('host actions (acceptance 5)', () => {
  it('dual-tagged namespaces never collide: native "host:x" vs host-added "x"', () => {
    const store = new HandoffStore();
    const job = v2Job({
      id: 'job-adv',
      resultV2: { status: 'completed', action_items: [{ id: 'host:x', text: 'T', owner: 'o', risk_refs: [] }] } as unknown as Job['resultV2'],
    });
    const h = store.createHandoff(() => job, 'job-adv');
    const added = store.addHostAction({ handoff_id: h.handoff_id, source_action_id: 'x', source: { text: 'host thing' }, host: 'codex' });
    expect(h.actions[0].action_key).toBe(`${h.handoff_id}:native:host:x`);
    expect(added.action_key).toBe(`${h.handoff_id}:host:x`);
    expect(added.host_added).toBe(true);
    // receipts address each unambiguously; digest untouched
    store.reportReceipt(receipt(h.handoff_id, added.action_key) as never);
    expect(store.status(h.handoff_id).handoff.digest).toBe(h.digest);
    expect(store.status(h.handoff_id).handoff.snapshot.actions).toHaveLength(1);
  });

  it('host action retries are idempotent; conflicting retries are rejected', () => {
    const { store, handoff } = storeWithV1();
    const input = { handoff_id: handoff.handoff_id, source_action_id: 'extra', source: { text: 'E' }, host: 'codex' };
    const a1 = store.addHostAction(input);
    const before = store.status(handoff.handoff_id);
    expect(store.addHostAction(input)).toEqual(a1);
    expect(store.status(handoff.handoff_id)).toEqual(before);
    expect(() => store.addHostAction({ ...input, source: { text: 'DIFFERENT' } })).toThrow(/different payload/);
    // a host-identity-only change is also a different payload
    expect(() => store.addHostAction({ ...input, host: 'other-host' })).toThrow(/different payload/);
    expect(store.status(handoff.handoff_id)).toEqual(before);
  });

  it('a host-identity-only change makes a disposition/receipt replay a conflict', () => {
    const { store, handoff, key1 } = storeWithV1();
    const hid = handoff.handoff_id;
    store.reportDisposition(disp(hid, key1) as never);
    store.reportReceipt(receipt(hid, key1) as never);
    const before = store.status(hid);
    expect(() => store.reportDisposition(disp(hid, key1, { host: 'other-host' }) as never)).toThrow(/different payload/);
    expect(() => store.reportReceipt(receipt(hid, key1, { host: 'other-host' }) as never)).toThrow(/different payload/);
    expect(store.status(hid)).toEqual(before);
  });
});

describe('independence & rollup (acceptance 6, 7)', () => {
  it('receipts precede dispositions and follow declined ones without rewriting anything', () => {
    const { store, handoff, key1, key2 } = storeWithV1();
    const hid = handoff.handoff_id;
    store.reportReceipt(receipt(hid, key1) as never); // receipt first, no disposition yet
    let st = store.status(hid);
    expect(st.rollup.per_action[0]).toMatchObject({ current_disposition: null, latest_outcome: 'succeeded', reported: true });
    store.reportDisposition(disp(hid, key2, { disposition: 'declined' }) as never);
    store.reportReceipt(receipt(hid, key2, { receipt_id: 'r-2' }) as never); // receipt after declined
    st = store.status(hid);
    expect(st.rollup.per_action[1]).toMatchObject({ current_disposition: 'declined', latest_outcome: 'succeeded' });
  });

  it('rollup: succeeded-with-evidence / deferred / untouched — untouched is unreported, never "unexecuted"', () => {
    const { store, handoff, key1, key2 } = storeWithV1();
    const hid = handoff.handoff_id;
    store.reportReceipt(receipt(hid, key1, {
      evidence: [{ kind: 'test-run', ref: 'ci/123' }],
      verification: { method: 'ran the test suite', by: 'codex' },
    }) as never);
    store.reportDisposition(disp(hid, key2, { disposition: 'deferred' }) as never);
    const st = store.status(hid);
    expect(st.rollup.per_action[0]).toMatchObject({ latest_outcome: 'succeeded', receipt_count: 1, reported: true });
    expect(st.rollup.per_action[1]).toMatchObject({ current_disposition: 'deferred', latest_outcome: null, reported: true });
    expect(st.rollup.counts).toEqual({ actions: 2, reported_actions: 2, receipts: 1, dispositions: 1, assignments: 0, open_assignments: 0, overdue_assignments: 0 });
    const third = store.addHostAction({ handoff_id: hid, source_action_id: 'later', source: { text: 'L' }, host: 'codex' });
    const st2 = store.status(hid);
    expect(st2.rollup.per_action.find((p) => p.action_key === third.action_key)).toMatchObject({ reported: false, current_disposition: null, latest_outcome: null });
    expect(JSON.stringify(st2)).not.toContain('unexecuted');
  });
});

describe('concurrency (acceptance 8)', () => {
  it('duplicate concurrent receipts land once; competing dispositions both land in seq order', async () => {
    const { handoff, key1 } = storeWithV1();
    const store = new HandoffStore();
    const jobs = new Map([['job-v1', v1Job()]]);
    const h = store.createHandoff((id) => jobs.get(id), 'job-v1');
    const tools = buildHandoffTools(store, (id) => jobs.get(id));
    const call = (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.definition.name === name)!.handler(args);
    const hid = h.handoff_id;
    const k = h.actions[0].action_key;
    void key1; void handoff;
    const [a, b] = await Promise.all([
      call('report_receipt', receipt(hid, k)),
      call('report_receipt', receipt(hid, k)),
    ]);
    expect((a as { seq: number }).seq).toBe((b as { seq: number }).seq);
    expect(store.status(hid).rollup.counts.receipts).toBe(1);
    await Promise.all([
      call('report_disposition', disp(hid, k, { disposition_id: 'dx', disposition: 'accepted' })),
      call('report_disposition', disp(hid, k, { disposition_id: 'dy', disposition: 'deferred' })),
    ]);
    const st = store.status(hid);
    expect(st.rollup.counts.dispositions).toBe(2);
    expect(st.handoff.dispositions.map((d) => d.seq)).toEqual([2, 3]);
    // the winner is the later-accepted report (dy: deferred, seq 3)
    expect(st.rollup.per_action[0].current_disposition).toBe('deferred');
  });
});

describe('review R1 hardening', () => {
  it('independent vector: unicode + array order + v2 shape digest to the pinned sha256', () => {
    const snapshot: DecisionSnapshot = {
      digest_version: 1, protocol: 'v2', native_status: 'completed',
      actions: [{ id: 'a1', text: '做 X', owner: 'o', risk_refs: ['r2', 'r10'] }],
    };
    expect(canonicalStringify(snapshot)).toBe(
      '{"actions":[{"id":"a1","owner":"o","risk_refs":["r2","r10"],"text":"做 X"}],"digest_version":1,"native_status":"completed","protocol":"v2"}'
    );
    expect(snapshotDigest(snapshot)).toBe('cfc83678bae939da38e83f9ced3e6875ef3e6052c604ffda2909d8a107a79543');
    // integer-like keys sort as strings, not numerically (direct emission, no JS key-order trap)
    expect(canonicalStringify({ '2': 'b', '10': 'a', '1': 'c' })).toBe('{"1":"c","10":"a","2":"b"}');
    // sparse arrays canonicalize per JSON semantics (holes read as null)
    expect(canonicalStringify(Array(2))).toBe('[null,null]');
  });

  it('a timeout job has no result and cannot open a handoff', () => {
    const store = new HandoffStore();
    const waiting = v1Job({ id: 'job-t', status: 'timeout', result: undefined });
    expect(() => store.createHandoff(() => waiting, 'job-t')).toThrow(/status: timeout/);
    const landed = v1Job({ id: 'job-t', status: 'partial' });
    expect(store.createHandoff(() => landed, 'job-t').snapshot.native_status).toBe('completed');
  });

  it('isolated single-field changes are conflicts (digest presence, summary)', () => {
    const { store, handoff, key1 } = storeWithV1();
    const hid = handoff.handoff_id;
    store.reportReceipt(receipt(hid, key1) as never); // recorded WITHOUT package_digest
    const before = store.status(hid);
    // identical replay still fine
    expect(store.reportReceipt(receipt(hid, key1) as never).seq).toBe(1);
    // adding ONLY a (valid) package_digest is a different payload
    expect(() => store.reportReceipt(receipt(hid, key1, { package_digest: handoff.digest }) as never)).toThrow(/different payload/);
    // changing ONLY summary is a different payload
    expect(() => store.reportReceipt(receipt(hid, key1, { summary: 's' }) as never)).toThrow(/different payload/);
    expect(store.status(hid)).toEqual(before);
  });

  it('seq accounting: host actions consume seq; replays never do', () => {
    const { store, handoff, key1 } = storeWithV1();
    const hid = handoff.handoff_id;
    const added = store.addHostAction({ handoff_id: hid, source_action_id: 'x1', source: { text: 'X' }, host: 'codex' });
    expect(added.added_seq).toBe(1);
    expect(store.addHostAction({ handoff_id: hid, source_action_id: 'x1', source: { text: 'X' }, host: 'codex' }).added_seq).toBe(1);
    const d = store.reportDisposition(disp(hid, key1) as never);
    expect(d.seq).toBe(2);
  });

  it('non-JSON host sources are rejected (Date, typed array, nested class instance)', () => {
    const { store, handoff } = storeWithV1();
    const hid = handoff.handoff_id;
    const before = store.status(hid);
    expect(() => store.addHostAction({ handoff_id: hid, source_action_id: 'd', source: { when: new Date() } as never, host: 'h' }))
      .toThrow(/plain objects|not JSON/);
    expect(() => store.addHostAction({ handoff_id: hid, source_action_id: 't', source: { buf: new Uint8Array([1]) } as never, host: 'h' }))
      .toThrow(/plain objects|not JSON/);
    expect(store.status(hid)).toEqual(before);
  });

  it('returned objects are clones: mutating them never reaches the store', () => {
    const { store, handoff } = storeWithV1();
    const hid = handoff.handoff_id;
    (handoff.actions[0].source as { title: string }).title = 'MUTATED';
    handoff.snapshot.actions[0].title = 'MUTATED';
    const st = store.status(hid);
    expect(st.handoff.actions[0].source.title).toBe('Do it');
    (st.handoff.actions[0].source as { title: string }).title = 'MUTATED-2';
    expect(store.status(hid).handoff.actions[0].source.title).toBe('Do it');
  });

  it('nested unknown fields in evidence/verification are rejected', async () => {
    const store = new HandoffStore();
    const jobs = new Map([['job-v1', v1Job()]]);
    const tools = buildHandoffTools(store, (id) => jobs.get(id));
    const call = (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.definition.name === name)!.handler(args);
    const created = await call('create_handoff', { job_id: 'job-v1' }) as { handoff_id: string; actions: { action_key: string }[] };
    const hid = created.handoff_id;
    const k = created.actions[0].action_key;
    await expect(call('report_receipt', { ...receipt(hid, k), evidence: [{ kind: 'x', ref: 'y', bogus: 1 }] })).rejects.toThrow(/unknown field "bogus"/);
    await expect(call('report_receipt', { ...receipt(hid, k), verification: { method: 'm', by: 'b', extra: 1 } })).rejects.toThrow(/unknown field "extra"/);
    expect(store.status(hid).rollup.counts.receipts).toBe(0);
  });

  it('runtime guard: handlers touch no job/provider entrypoint beyond the single create lookup', async () => {
    const store = new HandoffStore();
    const job = v1Job();
    let lookups = 0;
    const getJob = (id: string) => {
      lookups++;
      if (lookups > 1) throw new Error('guard: unexpected job lookup');
      return id === 'job-v1' ? job : undefined;
    };
    const tools = buildHandoffTools(store, getJob);
    const call = (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.definition.name === name)!.handler(args);
    const created = await call('create_handoff', { job_id: 'job-v1' }) as { handoff_id: string; actions: { action_key: string }[] };
    await call('create_handoff', { job_id: 'job-v1' }); // byJob hit: no lookup
    const hid = created.handoff_id;
    const k = created.actions[0].action_key;
    await call('add_host_action', { handoff_id: hid, source_action_id: 'g', source: { text: 'G' }, host: 'codex' });
    await call('report_disposition', disp(hid, k));
    await call('report_receipt', receipt(hid, k));
    await call('report_receipt', receipt(hid, k)); // replay
    await expect(call('report_receipt', { ...receipt(hid, k), outcome: 'failed' })).rejects.toThrow(/different payload/);
    await call('handoff_status', { handoff_id: hid });
    expect(lookups).toBe(1);
  });
});

describe('tool surface & zero execution (acceptance 9, 10)', () => {
  it('exposes exactly the seven handoff tools', () => {
    expect(HANDOFF_TOOL_DEFINITIONS.map((d) => d.name)).toEqual([
      'create_handoff', 'add_host_action', 'report_disposition', 'report_receipt',
      'create_human_assignment', 'close_human_assignment', 'handoff_status',
    ]);
  });

  it('src/handoff imports neither child_process nor the provider layer', () => {
    for (const f of ['store.ts', 'tools.ts', 'digest.ts', 'types.ts', 'manifest.ts']) {
      const src = readFileSync(join(process.cwd(), 'src/handoff', f), 'utf-8');
      expect(src, f).not.toContain('child_process');
      expect(src, f).not.toContain('providers/');
    }
  });

  it('strict validation: unknown fields, nulls, and bad enums are rejected before any state change', async () => {
    const store = new HandoffStore();
    const jobs = new Map([['job-v1', v1Job()]]);
    const tools = buildHandoffTools(store, (id) => jobs.get(id));
    const call = (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.definition.name === name)!.handler(args);
    await expect(call('create_handoff', { job_id: 'job-v1', bogus: 1 })).rejects.toThrow(/unknown field "bogus"/);
    const created = await call('create_handoff', { job_id: 'job-v1' }) as { handoff_id: string; actions: { action_key: string }[] };
    const hid = created.handoff_id;
    const k = created.actions[0].action_key;
    await expect(call('report_disposition', { ...disp(hid, k), note: null })).rejects.toThrow(/null is not treated as absent/);
    await expect(call('report_disposition', { ...disp(hid, k), disposition: 'maybe' })).rejects.toThrow(/must be one of/);
    await expect(call('report_receipt', { ...receipt(hid, k), evidence: undefined })).rejects.toThrow(/evidence must be an array/);
    expect(store.status(hid).rollup.counts).toEqual({ actions: 2, reported_actions: 0, receipts: 0, dispositions: 0, assignments: 0, open_assignments: 0, overdue_assignments: 0 });
  });
});
