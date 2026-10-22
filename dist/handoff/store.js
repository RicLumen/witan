/**
 * In-memory handoff store (spec: docs/protocols/handoff-receipts.md).
 *
 * Every mutating method is fully synchronous: validate → allocate seq
 * → append happens with no intervening await, so concurrent MCP
 * handlers cannot interleave inside a mutation. Rejected operations
 * never change state. All returned records are deep clones — callers
 * can never mutate the store through a result.
 */
import { randomUUID } from 'node:crypto';
import { assertJsonValue, canonicalEqual, snapshotDigest } from './digest.js';
import { DIGEST_VERSION, } from './types.js';
/** Retention cap (spec: docs/architecture/persistence.md) — checked only for genuinely new handoffs, after the existing-handoff lookup. */
export const MAX_HANDOFFS = 10_000;
const DISPOSITIONS = ['accepted', 'declined', 'deferred', 'needs_human'];
const OUTCOMES = ['succeeded', 'failed', 'partial', 'unknown'];
function clone(value) {
    return structuredClone(value);
}
function isPlainObject(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function rejectUnknownKeys(tool, obj, allowed) {
    for (const key of Object.keys(obj)) {
        if (!allowed.includes(key))
            throw new Error(`${tool}: unknown field "${key}"`);
    }
}
function reqString(tool, obj, field) {
    const v = obj[field];
    if (typeof v !== 'string' || !v.trim())
        throw new Error(`${tool}: ${field} must be a non-empty string`);
    return v;
}
function optString(tool, obj, field) {
    const v = obj[field];
    if (v === undefined)
        return undefined;
    if (typeof v !== 'string')
        throw new Error(`${tool}: ${field} must be a string when provided (null is not treated as absent)`);
    return v;
}
export function validateCreateHandoffArgs(raw) {
    const tool = 'create_handoff';
    if (!isPlainObject(raw))
        throw new Error(`${tool}: arguments must be an object`);
    rejectUnknownKeys(tool, raw, ['job_id']);
    return { job_id: reqString(tool, raw, 'job_id') };
}
export function validateStatusArgs(raw) {
    const tool = 'handoff_status';
    if (!isPlainObject(raw))
        throw new Error(`${tool}: arguments must be an object`);
    rejectUnknownKeys(tool, raw, ['handoff_id']);
    return { handoff_id: reqString(tool, raw, 'handoff_id') };
}
export function validateAddHostActionArgs(raw) {
    const tool = 'add_host_action';
    if (!isPlainObject(raw))
        throw new Error(`${tool}: arguments must be an object`);
    rejectUnknownKeys(tool, raw, ['handoff_id', 'source_action_id', 'source', 'host']);
    const source = raw.source;
    if (!isPlainObject(source))
        throw new Error(`${tool}: source must be an object (the host action's content)`);
    try {
        assertJsonValue(source, 'source');
    }
    catch (e) {
        throw new Error(`${tool}: ${e.message}`);
    }
    return {
        handoff_id: reqString(tool, raw, 'handoff_id'),
        source_action_id: reqString(tool, raw, 'source_action_id'),
        source: clone(source),
        host: reqString(tool, raw, 'host'),
    };
}
export function validateDispositionArgs(raw) {
    const tool = 'report_disposition';
    if (!isPlainObject(raw))
        throw new Error(`${tool}: arguments must be an object`);
    rejectUnknownKeys(tool, raw, ['handoff_id', 'disposition_id', 'action_key', 'disposition', 'host', 'at', 'note']);
    const disposition = reqString(tool, raw, 'disposition');
    if (!DISPOSITIONS.includes(disposition)) {
        throw new Error(`${tool}: disposition must be one of ${DISPOSITIONS.join(' | ')}`);
    }
    const out = {
        handoff_id: reqString(tool, raw, 'handoff_id'),
        disposition_id: reqString(tool, raw, 'disposition_id'),
        action_key: reqString(tool, raw, 'action_key'),
        disposition: disposition,
        host: reqString(tool, raw, 'host'),
        at: reqString(tool, raw, 'at'),
    };
    const note = optString(tool, raw, 'note');
    if (note !== undefined)
        out.note = note;
    return out;
}
/**
 * Round-3 P2: field-shape validators shared by the live arg validators
 * and the replay path, so a history the live store would have rejected
 * is rejected at startup too. `tool` is the error prefix: the live
 * validators pass their tool name, replay passes a `replay:<kind>` tag
 * whose errors are re-wrapped by replay()'s startup-refusal message.
 */
export function validateEvidenceItems(tool, evidence) {
    if (!Array.isArray(evidence))
        throw new Error(`${tool}: evidence must be an array (possibly empty)`);
    return evidence.map((e, i) => {
        if (!isPlainObject(e))
            throw new Error(`${tool}: evidence[${i}] must be an object`);
        rejectUnknownKeys(tool, e, ['kind', 'ref', 'note']);
        const kind = reqString(tool, e, 'kind');
        const ref = reqString(tool, e, 'ref');
        const note = optString(tool, e, 'note');
        return note === undefined ? { kind, ref } : { kind, ref, note };
    });
}
export function validateVerificationField(tool, raw) {
    if (raw.verification === undefined)
        return undefined;
    if (!isPlainObject(raw.verification))
        throw new Error(`${tool}: verification must be an object when provided`);
    rejectUnknownKeys(tool, raw.verification, ['method', 'by']);
    return {
        method: reqString(tool, raw.verification, 'method'),
        by: reqString(tool, raw.verification, 'by'),
    };
}
export function validateReceiptArgs(raw) {
    const tool = 'report_receipt';
    if (!isPlainObject(raw))
        throw new Error(`${tool}: arguments must be an object`);
    rejectUnknownKeys(tool, raw, [
        'handoff_id', 'receipt_id', 'package_digest', 'action_key', 'attempt_id',
        'host', 'at', 'outcome', 'summary', 'evidence', 'verification',
    ]);
    const outcome = reqString(tool, raw, 'outcome');
    if (!OUTCOMES.includes(outcome)) {
        throw new Error(`${tool}: outcome must be one of ${OUTCOMES.join(' | ')}`);
    }
    const evidence = validateEvidenceItems(tool, raw.evidence);
    const out = {
        handoff_id: reqString(tool, raw, 'handoff_id'),
        receipt_id: reqString(tool, raw, 'receipt_id'),
        action_key: reqString(tool, raw, 'action_key'),
        attempt_id: reqString(tool, raw, 'attempt_id'),
        host: reqString(tool, raw, 'host'),
        at: reqString(tool, raw, 'at'),
        outcome: outcome,
        evidence,
    };
    const digest = optString(tool, raw, 'package_digest');
    if (digest !== undefined)
        out.package_digest = digest;
    const summary = optString(tool, raw, 'summary');
    if (summary !== undefined)
        out.summary = summary;
    const verification = validateVerificationField(tool, raw);
    if (verification !== undefined)
        out.verification = verification;
    return out;
}
/**
 * Round-3 P2: stored-record shape validators for the replay path. Each
 * mirrors its live counterpart's field rules exactly (non-blank strings
 * via reqString, the shared evidence/verification validators, no
 * unknown keys) — the storage-consistency checks (seq order, refs,
 * digests, duplicates) stay in replay() itself, which needs the
 * accumulated state.
 */
function validateReplayHostAction(action) {
    const tool = 'replay:host_action_added';
    rejectUnknownKeys(tool, action, [
        'action_key', 'source_action_id', 'host_added', 'source', 'added_by', 'added_seq',
    ]);
    if (action.host_added !== true)
        throw new Error(`${tool}: host_added must be true`);
    reqString(tool, action, 'action_key');
    reqString(tool, action, 'source_action_id');
    reqString(tool, action, 'added_by');
    // The live path always stores the host action's content object, and
    // rejects non-JSON content recursively (assertJsonValue) — e.g. a
    // {"n":1e400} parsed to Infinity. Replay enforces the same, otherwise
    // a tampered history could smuggle in values the live store could
    // never have written (round-4 P2).
    if (!isPlainObject(action.source))
        throw new Error(`${tool}: source must be an object`);
    assertJsonValue(action.source, 'source');
}
function validateReplayDisposition(d) {
    const tool = 'replay:disposition_recorded';
    rejectUnknownKeys(tool, d, [
        'handoff_id', 'disposition_id', 'action_key', 'disposition', 'host', 'at', 'note', 'seq',
    ]);
    reqString(tool, d, 'handoff_id');
    reqString(tool, d, 'disposition_id');
    reqString(tool, d, 'action_key');
    if (!DISPOSITIONS.includes(d.disposition)) {
        throw new Error(`${tool}: disposition must be one of ${DISPOSITIONS.join(' | ')}`);
    }
    reqString(tool, d, 'host');
    reqString(tool, d, 'at');
    optString(tool, d, 'note');
}
function validateReplayReceipt(r) {
    const tool = 'replay:receipt_recorded';
    rejectUnknownKeys(tool, r, [
        'handoff_id', 'receipt_id', 'package_digest', 'action_key', 'attempt_id',
        'host', 'at', 'outcome', 'summary', 'evidence', 'verification', 'seq',
    ]);
    reqString(tool, r, 'handoff_id');
    reqString(tool, r, 'receipt_id');
    reqString(tool, r, 'action_key');
    reqString(tool, r, 'attempt_id');
    if (!OUTCOMES.includes(r.outcome)) {
        throw new Error(`${tool}: outcome must be one of ${OUTCOMES.join(' | ')}`);
    }
    reqString(tool, r, 'host');
    reqString(tool, r, 'at');
    optString(tool, r, 'package_digest');
    optString(tool, r, 'summary');
    validateEvidenceItems(tool, r.evidence);
    validateVerificationField(tool, r);
}
/** Build the frozen decision snapshot from a job's materialized result. Throws when no result exists yet. */
export function snapshotFromJob(job) {
    let snapshot;
    if (job.resultV2) {
        snapshot = {
            digest_version: DIGEST_VERSION,
            protocol: 'v2',
            native_status: job.resultV2.status,
            actions: clone(job.resultV2.action_items),
        };
    }
    else if (job.result) {
        snapshot = {
            digest_version: DIGEST_VERSION,
            protocol: 'v1',
            native_status: job.result.status,
            actions: clone(job.result.actionItems),
        };
    }
    else {
        throw new Error(`create_handoff: job ${job.id} has no materialized result yet (status: ${job.status})`);
    }
    // The snapshot must be plain JSON: anything else would make the
    // digest and payload comparisons lie (see assertJsonValue).
    assertJsonValue(snapshot.actions, 'snapshot.actions');
    return snapshot;
}
export class HandoffStore {
    opts;
    byId = new Map();
    byJob = new Map();
    lastSeq = new Map();
    seqGlobal = 0;
    constructor(opts = {}) {
        this.opts = opts;
    }
    /** Next per-handoff sequence number, without allocating it. */
    peekSeq(handoffId) {
        return (this.lastSeq.get(handoffId) ?? 0) + 1;
    }
    /**
     * Durably append the event for a mutation BEFORE applying it in
     * memory (commit boundary = the append). Idempotent retries never
     * reach this point — they append nothing. A failed append aborts
     * the mutation with memory untouched and marks health failed.
     */
    emit(kind, payload) {
        const append = this.opts.appendEvent;
        if (!append)
            return;
        this.opts.health?.assertWritable('handoff mutation');
        const event = {
            v: 1,
            seq_global: this.seqGlobal + 1,
            at: new Date().toISOString(),
            kind,
            payload,
        };
        try {
            append(event);
        }
        catch (err) {
            throw this.opts.health ? this.opts.health.fail('handoff mutation', err) : err;
        }
        this.seqGlobal = event.seq_global;
    }
    /** All handoffs in creation order (deep clones). */
    listHandoffs() {
        return [...this.byId.values()].map((h) => clone(h));
    }
    get handoffCount() {
        return this.byId.size;
    }
    get seqGlobalHighWater() {
        return this.seqGlobal;
    }
    requireHandoff(tool, handoffId) {
        const h = this.byId.get(handoffId);
        if (!h)
            throw new Error(`${tool}: unknown handoff_id: ${handoffId}`);
        return h;
    }
    requireAction(tool, h, actionKey) {
        const a = h.actions.find((x) => x.action_key === actionKey);
        if (!a)
            throw new Error(`${tool}: unknown action_key for this handoff: ${actionKey}`);
        return a;
    }
    /** One handoff per job; repeat calls return the existing handoff — checked BEFORE the job lookup, so eviction is safe. */
    createHandoff(getJob, jobId) {
        const existing = this.byJob.get(jobId);
        if (existing)
            return clone(this.byId.get(existing));
        // Retention cap applies only here: after the existing-handoff
        // lookup, for genuinely new creations. Existing handoffs stay
        // fully usable at the cap, and nothing is ever auto-deleted.
        const max = this.opts.maxHandoffs ?? MAX_HANDOFFS;
        if (this.byId.size >= max) {
            throw new Error(`create_handoff: handoff limit reached (${max}); export and rotate the state log before creating new handoffs (no record is deleted automatically)`);
        }
        const job = getJob(jobId);
        if (!job)
            throw new Error(`create_handoff: unknown job_id: ${jobId}`);
        const snapshot = snapshotFromJob(job);
        const handoffId = 'h_' + randomUUID();
        const actions = snapshot.actions.map((action) => {
            const id = action.id;
            if (typeof id !== 'string' || !id) {
                throw new Error('create_handoff: a result action has no string id and cannot be handed off');
            }
            return {
                action_key: `${handoffId}:native:${id}`,
                source_action_id: id,
                host_added: false,
                source: action,
            };
        });
        const handoff = {
            handoff_id: handoffId,
            created_at: new Date().toISOString(),
            job_id: jobId,
            digest: snapshotDigest(snapshot),
            snapshot,
            actions,
            dispositions: [],
            receipts: [],
        };
        this.emit('handoff_created', { handoff: clone(handoff) });
        this.byId.set(handoffId, handoff);
        this.byJob.set(jobId, handoffId);
        return clone(handoff);
    }
    addHostAction(input) {
        const tool = 'add_host_action';
        // Enforce at the storage boundary too, not only in arg validation:
        // direct in-process callers must not smuggle non-JSON sources in.
        try {
            assertJsonValue(input.source, 'source');
        }
        catch (e) {
            throw new Error(`${tool}: ${e.message}`);
        }
        const h = this.requireHandoff(tool, input.handoff_id);
        const key = `${h.handoff_id}:host:${input.source_action_id}`;
        const existing = h.actions.find((a) => a.action_key === key);
        if (existing) {
            const submitted = { source_action_id: existing.source_action_id, source: existing.source, host: existing.added_by };
            const incoming = { source_action_id: input.source_action_id, source: input.source, host: input.host };
            if (canonicalEqual(submitted, incoming))
                return clone(existing);
            throw new Error(`${tool}: host action "${input.source_action_id}" already exists with a different payload`);
        }
        const action = {
            action_key: key,
            source_action_id: input.source_action_id,
            host_added: true,
            source: clone(input.source),
            added_by: input.host,
            added_seq: this.peekSeq(h.handoff_id),
        };
        this.emit('host_action_added', { handoff_id: h.handoff_id, action: clone(action) });
        this.lastSeq.set(h.handoff_id, action.added_seq);
        h.actions.push(action);
        return clone(action);
    }
    reportDisposition(input) {
        const tool = 'report_disposition';
        const h = this.requireHandoff(tool, input.handoff_id);
        this.requireAction(tool, h, input.action_key);
        const existing = h.dispositions.find((d) => d.disposition_id === input.disposition_id);
        if (existing) {
            const { seq: _seq, ...submitted } = existing;
            if (canonicalEqual(submitted, input))
                return clone(existing);
            throw new Error(`${tool}: disposition_id "${input.disposition_id}" already recorded with a different payload`);
        }
        const stored = { ...clone(input), seq: this.peekSeq(h.handoff_id) };
        this.emit('disposition_recorded', { handoff_id: h.handoff_id, disposition: clone(stored) });
        this.lastSeq.set(h.handoff_id, stored.seq);
        h.dispositions.push(stored);
        return clone(stored);
    }
    reportReceipt(input) {
        const tool = 'report_receipt';
        const h = this.requireHandoff(tool, input.handoff_id);
        this.requireAction(tool, h, input.action_key);
        if (input.package_digest !== undefined && input.package_digest !== h.digest) {
            throw new Error(`${tool}: package_digest does not match this handoff's digest`);
        }
        const existing = h.receipts.find((r) => r.receipt_id === input.receipt_id);
        if (existing) {
            const { seq: _seq, ...submitted } = existing;
            if (canonicalEqual(submitted, input))
                return clone(existing);
            throw new Error(`${tool}: receipt_id "${input.receipt_id}" already recorded with a different payload`);
        }
        const attemptClash = h.receipts.find((r) => r.action_key === input.action_key && r.attempt_id === input.attempt_id);
        if (attemptClash) {
            throw new Error(`${tool}: attempt_id "${input.attempt_id}" already has a receipt for this action`);
        }
        const stored = { ...clone(input), seq: this.peekSeq(h.handoff_id) };
        this.emit('receipt_recorded', { handoff_id: h.handoff_id, receipt: clone(stored) });
        this.lastSeq.set(h.handoff_id, stored.seq);
        h.receipts.push(stored);
        return clone(stored);
    }
    status(handoffId) {
        const h = this.requireHandoff('handoff_status', handoffId);
        const per_action = h.actions.map((a) => {
            const disps = h.dispositions.filter((d) => d.action_key === a.action_key);
            const recs = h.receipts.filter((r) => r.action_key === a.action_key);
            return {
                action_key: a.action_key,
                host_added: a.host_added,
                current_disposition: disps.length ? disps[disps.length - 1].disposition : null,
                latest_outcome: recs.length ? recs[recs.length - 1].outcome : null,
                receipt_count: recs.length,
                reported: disps.length > 0 || recs.length > 0,
            };
        });
        return {
            handoff: clone(h),
            rollup: {
                per_action,
                counts: {
                    actions: h.actions.length,
                    reported_actions: per_action.filter((p) => p.reported).length,
                    receipts: h.receipts.length,
                    dispositions: h.dispositions.length,
                },
            },
        };
    }
    // ------------------------------------------------------------ replay
    /**
     * Rebuild a store from a committed event history (startup replay /
     * state export). Uses a dedicated restore path: no job lookups, no
     * new ids or timestamps, no event emission. The validation set is
     * the in-memory invariant set — a history the live store would have
     * rejected is rejected here too, and the file is never modified.
     */
    static fromEvents(events, opts = {}) {
        const store = new HandoffStore(opts);
        store.replay(events);
        return store;
    }
    replay(events) {
        const invalid = (ev, why) => new Error(`handoffs.jsonl: invalid history at seq_global ${ev.seq_global}: ${why}; refusing to start — the file was not modified`);
        const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
        let lastGlobal = 0;
        for (const ev of events) {
            if (!isInt(ev.seq_global) || ev.seq_global <= lastGlobal) {
                throw invalid(ev, 'seq_global is not a strictly increasing integer');
            }
            lastGlobal = ev.seq_global;
            switch (ev.kind) {
                case 'handoff_created': {
                    const h = ev.payload?.handoff;
                    if (!h || typeof h !== 'object' || !isPlainObject(h.snapshot) || !Array.isArray(h.actions)) {
                        throw invalid(ev, 'handoff_created payload is not a complete handoff record');
                    }
                    // Round-3 P2: the live path always writes non-blank ids and a
                    // fixed record shape — replay enforces the same.
                    try {
                        rejectUnknownKeys('replay:handoff_created', h, [
                            'handoff_id', 'created_at', 'job_id', 'digest', 'snapshot', 'actions', 'dispositions', 'receipts',
                        ]);
                        reqString('replay:handoff_created', h, 'handoff_id');
                        reqString('replay:handoff_created', h, 'job_id');
                        reqString('replay:handoff_created', h, 'digest');
                        reqString('replay:handoff_created', h, 'created_at');
                    }
                    catch (e) {
                        throw invalid(ev, e.message);
                    }
                    if (this.byId.has(h.handoff_id))
                        throw invalid(ev, `duplicate create for handoff ${h.handoff_id}`);
                    if (this.byJob.has(h.job_id))
                        throw invalid(ev, `second handoff for job ${h.job_id} (one handoff per job)`);
                    if (!Array.isArray(h.dispositions) || h.dispositions.length > 0 ||
                        !Array.isArray(h.receipts) || h.receipts.length > 0) {
                        throw invalid(ev, 'handoff_created payload must start with empty dispositions/receipts');
                    }
                    if (snapshotDigest(h.snapshot) !== h.digest)
                        throw invalid(ev, 'digest does not match the frozen snapshot');
                    const keys = new Set();
                    for (const a of h.actions) {
                        if (!isPlainObject(a) || a.host_added !== false) {
                            throw invalid(ev, 'handoff_created actions must be native actions');
                        }
                        try {
                            rejectUnknownKeys('replay:handoff_created', a, [
                                'action_key', 'source_action_id', 'host_added', 'source',
                            ]);
                            reqString('replay:handoff_created', a, 'action_key');
                            reqString('replay:handoff_created', a, 'source_action_id');
                        }
                        catch (e) {
                            throw invalid(ev, e.message);
                        }
                        if (keys.has(a.action_key))
                            throw invalid(ev, `duplicate action_key ${a.action_key}`);
                        keys.add(a.action_key);
                        // P2-1: a native action's payload is bound to the frozen
                        // snapshot — the digest covers the snapshot, so the action
                        // must be byte-identical to its snapshot entry. Tampering
                        // with `source` while keeping the digest is rejected.
                        if (typeof a.source_action_id !== 'string' || !a.source_action_id) {
                            throw invalid(ev, 'handoff_created native action is missing source_action_id');
                        }
                        if (a.action_key !== `${h.handoff_id}:native:${a.source_action_id}`) {
                            throw invalid(ev, `handoff_created native action_key ${a.action_key} does not match its source_action_id`);
                        }
                        const snapAction = h.snapshot.actions.find((s) => isPlainObject(s) && s.id === a.source_action_id);
                        if (!snapAction || !canonicalEqual(a.source, snapAction)) {
                            throw invalid(ev, `handoff_created native action ${a.action_key} differs from the frozen snapshot`);
                        }
                    }
                    // P2-1 (re-review): the native action set must cover the
                    // frozen snapshot exactly — deleting every native action
                    // while keeping the snapshot/digest was previously accepted.
                    const snapIds = h.snapshot.actions
                        .filter((s) => isPlainObject(s) && typeof s.id === 'string')
                        .map((s) => s.id)
                        .sort();
                    const nativeIds = h.actions
                        .filter((a) => a.host_added === false)
                        .map((a) => a.source_action_id)
                        .sort();
                    if (snapIds.length !== nativeIds.length || !snapIds.every((id, i) => id === nativeIds[i])) {
                        throw invalid(ev, 'handoff_created native actions do not exactly cover the frozen snapshot actions');
                    }
                    const restored = clone(h);
                    this.byId.set(restored.handoff_id, restored);
                    this.byJob.set(restored.job_id, restored.handoff_id);
                    this.lastSeq.set(restored.handoff_id, 0);
                    break;
                }
                case 'host_action_added': {
                    const { handoff_id, action } = ev.payload ?? {};
                    const h = typeof handoff_id === 'string' ? this.byId.get(handoff_id) : undefined;
                    if (!h)
                        throw invalid(ev, `host_action_added references unknown handoff ${String(handoff_id)}`);
                    if (!isPlainObject(action))
                        throw invalid(ev, 'host_action_added payload is not a well-formed host action');
                    // Round-3 P2: field rules mirror the live validators — a record
                    // the live store would reject is rejected here too.
                    try {
                        validateReplayHostAction(action);
                    }
                    catch (e) {
                        throw invalid(ev, e.message);
                    }
                    if (action.action_key !== `${h.handoff_id}:host:${action.source_action_id}`) {
                        throw invalid(ev, 'host_action_added action_key does not match its source_action_id');
                    }
                    if (h.actions.some((a) => a.action_key === action.action_key)) {
                        throw invalid(ev, `duplicate action_key ${action.action_key}`);
                    }
                    if (!isInt(action.added_seq) || action.added_seq <= (this.lastSeq.get(h.handoff_id) ?? 0)) {
                        throw invalid(ev, 'host action added_seq is not an increasing integer');
                    }
                    h.actions.push(clone(action));
                    this.lastSeq.set(h.handoff_id, action.added_seq);
                    break;
                }
                case 'disposition_recorded': {
                    const { handoff_id, disposition } = ev.payload ?? {};
                    const h = typeof handoff_id === 'string' ? this.byId.get(handoff_id) : undefined;
                    if (!h)
                        throw invalid(ev, `disposition_recorded references unknown handoff ${String(handoff_id)}`);
                    if (!isPlainObject(disposition)) {
                        throw invalid(ev, 'disposition_recorded payload is not a well-formed disposition');
                    }
                    // Round-3 P2: field rules mirror the live validators — a record
                    // the live store would reject is rejected here too.
                    try {
                        validateReplayDisposition(disposition);
                    }
                    catch (e) {
                        throw invalid(ev, e.message);
                    }
                    // Round-3 P2: the disposition's own handoff_id must match the
                    // event payload's, as already enforced for receipts.
                    if (disposition.handoff_id !== handoff_id) {
                        throw invalid(ev, 'disposition_recorded disposition handoff_id does not match the event payload');
                    }
                    if (!h.actions.some((a) => a.action_key === disposition.action_key)) {
                        throw invalid(ev, `disposition references unknown action_key ${String(disposition.action_key)}`);
                    }
                    if (h.dispositions.some((d) => d.disposition_id === disposition.disposition_id)) {
                        throw invalid(ev, `duplicate disposition_id ${disposition.disposition_id}`);
                    }
                    if (!isInt(disposition.seq) || disposition.seq <= (this.lastSeq.get(h.handoff_id) ?? 0)) {
                        throw invalid(ev, 'disposition seq is not an increasing integer');
                    }
                    h.dispositions.push(clone(disposition));
                    this.lastSeq.set(h.handoff_id, disposition.seq);
                    break;
                }
                case 'receipt_recorded': {
                    const { handoff_id, receipt } = ev.payload ?? {};
                    const h = typeof handoff_id === 'string' ? this.byId.get(handoff_id) : undefined;
                    if (!h)
                        throw invalid(ev, `receipt_recorded references unknown handoff ${String(handoff_id)}`);
                    if (!isPlainObject(receipt)) {
                        throw invalid(ev, 'receipt_recorded payload is not a well-formed receipt');
                    }
                    // Round-3 P2: field rules mirror the live validators — a record
                    // the live store would reject is rejected here too.
                    try {
                        validateReplayReceipt(receipt);
                    }
                    catch (e) {
                        throw invalid(ev, e.message);
                    }
                    // P2-1 (re-review): the receipt's own handoff_id must match the
                    // event payload's — a receipt filed under the wrong handoff
                    // was previously accepted.
                    if (receipt.handoff_id !== handoff_id) {
                        throw invalid(ev, 'receipt_recorded receipt handoff_id does not match the event payload');
                    }
                    if (!h.actions.some((a) => a.action_key === receipt.action_key)) {
                        throw invalid(ev, `receipt references unknown action_key ${String(receipt.action_key)}`);
                    }
                    if (h.receipts.some((r) => r.receipt_id === receipt.receipt_id)) {
                        throw invalid(ev, `duplicate receipt_id ${receipt.receipt_id}`);
                    }
                    if (h.receipts.some((r) => r.action_key === receipt.action_key && r.attempt_id === receipt.attempt_id)) {
                        throw invalid(ev, `duplicate attempt_id ${String(receipt.attempt_id)} for the action`);
                    }
                    if (receipt.package_digest !== undefined && receipt.package_digest !== h.digest) {
                        throw invalid(ev, 'receipt package_digest does not match the handoff digest');
                    }
                    if (!isInt(receipt.seq) || receipt.seq <= (this.lastSeq.get(h.handoff_id) ?? 0)) {
                        throw invalid(ev, 'receipt seq is not an increasing integer');
                    }
                    h.receipts.push(clone(receipt));
                    this.lastSeq.set(h.handoff_id, receipt.seq);
                    break;
                }
                default:
                    throw invalid(ev, `unknown event kind ${String(ev.kind)}`);
            }
        }
        this.seqGlobal = lastGlobal;
    }
}
