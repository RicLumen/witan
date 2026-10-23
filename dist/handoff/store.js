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
import { assertJsonValue, assignmentDigest, canonicalEqual, snapshotDigest } from './digest.js';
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
    rejectUnknownKeys(tool, raw, ['handoff_id', 'include_manifests']);
    let includeManifests = false;
    if (raw.include_manifests !== undefined) {
        if (typeof raw.include_manifests !== 'boolean') {
            throw new Error(`${tool}: include_manifests must be a boolean when provided`);
        }
        includeManifests = raw.include_manifests;
    }
    return { handoff_id: reqString(tool, raw, 'handoff_id'), include_manifests: includeManifests };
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
    const out = [];
    for (let i = 0; i < evidence.length; i++) {
        // Index loop: map would skip holes; a sparse array serializes as
        // nulls and replay would reject the record (see validateRiskNotes).
        if (!(i in evidence))
            throw new Error(`${tool}: evidence[${i}] is missing (sparse arrays are not JSON values)`);
        const e = evidence[i];
        if (!isPlainObject(e))
            throw new Error(`${tool}: evidence[${i}] must be an object`);
        rejectUnknownKeys(tool, e, ['kind', 'ref', 'note']);
        const kind = reqString(tool, e, 'kind');
        const ref = reqString(tool, e, 'ref');
        const note = optString(tool, e, 'note');
        out.push(note === undefined ? { kind, ref } : { kind, ref, note });
    }
    return out;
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
const HUMAN_VIAS = ['human_feedback', 'host_observation'];
/** human_source shape validator, shared by the live arg validator and replay. */
export function validateHumanSource(tool, raw) {
    if (!isPlainObject(raw))
        throw new Error(`${tool}: human_source must be an object when provided`);
    rejectUnknownKeys(tool, raw, ['executor_label', 'via', 'confirmations_completed', 'note']);
    const via = reqString(tool, raw, 'via');
    if (!HUMAN_VIAS.includes(via)) {
        throw new Error(`${tool}: human_source.via must be one of ${HUMAN_VIAS.join(' | ')}`);
    }
    const out = { via: via };
    const label = optString(tool, raw, 'executor_label');
    if (label !== undefined)
        out.executor_label = label;
    if (raw.confirmations_completed !== undefined) {
        if (typeof raw.confirmations_completed !== 'boolean') {
            throw new Error(`${tool}: human_source.confirmations_completed must be a boolean when provided (omit it for unknown; null is not treated as absent)`);
        }
        out.confirmations_completed = raw.confirmations_completed;
    }
    const note = optString(tool, raw, 'note');
    if (note !== undefined)
        out.note = note;
    return out;
}
export function validateReceiptArgs(raw) {
    const tool = 'report_receipt';
    if (!isPlainObject(raw))
        throw new Error(`${tool}: arguments must be an object`);
    rejectUnknownKeys(tool, raw, [
        'handoff_id', 'receipt_id', 'package_digest', 'action_key', 'attempt_id',
        'host', 'at', 'outcome', 'summary', 'evidence', 'verification',
        'assignment_id', 'human_source',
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
    const assignmentId = optString(tool, raw, 'assignment_id');
    if (assignmentId !== undefined)
        out.assignment_id = assignmentId;
    if (raw.human_source !== undefined) {
        // An unattributed human origin with no assignment anchor is not recorded.
        if (assignmentId === undefined) {
            throw new Error(`${tool}: human_source requires assignment_id (an unanchored human-source claim is not recorded)`);
        }
        out.human_source = validateHumanSource(tool, raw.human_source);
    }
    return out;
}
const RISK_SOURCES = ['deliberation', 'host', 'unassessed'];
const CLOSURE_REASONS = ['completed', 'withdrawn', 'superseded', 'abandoned'];
/** risk_notes item validator, shared by the live arg validator and replay. */
export function validateRiskNotes(tool, raw) {
    if (!Array.isArray(raw)) {
        throw new Error(`${tool}: risk_notes must be an array (possibly empty; empty means the host declares no risk noted)`);
    }
    const out = [];
    for (let i = 0; i < raw.length; i++) {
        // Index loop on purpose: map/some skip holes, and a sparse array
        // would serialize holes as null — a record replay then rejects.
        if (!(i in raw))
            throw new Error(`${tool}: risk_notes[${i}] is missing (sparse arrays are not JSON values)`);
        const n = raw[i];
        if (!isPlainObject(n))
            throw new Error(`${tool}: risk_notes[${i}] must be an object`);
        rejectUnknownKeys(tool, n, ['category', 'detail', 'source']);
        const source = reqString(tool, n, 'source');
        if (!RISK_SOURCES.includes(source)) {
            throw new Error(`${tool}: risk_notes[${i}].source must be one of ${RISK_SOURCES.join(' | ')}`);
        }
        out.push({
            category: reqString(tool, n, 'category'),
            detail: reqString(tool, n, 'detail'),
            source: source,
        });
    }
    return out;
}
function optStringList(tool, obj, field) {
    const v = obj[field];
    if (v === undefined)
        return undefined;
    if (!Array.isArray(v)) {
        throw new Error(`${tool}: ${field} must be an array of strings when provided (null is not treated as absent)`);
    }
    const out = [];
    for (let i = 0; i < v.length; i++) {
        if (!(i in v))
            throw new Error(`${tool}: ${field}[${i}] is missing (sparse arrays are not JSON values)`);
        if (typeof v[i] !== 'string') {
            throw new Error(`${tool}: ${field} must be an array of strings when provided (null is not treated as absent)`);
        }
        out.push(v[i]);
    }
    return out;
}
/**
 * due_at must be ISO 8601 with an explicit timezone (Z or ±hh:mm) so
 * the overdue derivation is unambiguous. Calendar validity is checked
 * component-wise: Date.parse silently rolls nonexistent dates over
 * (2026-02-30 → Mar 2), so it cannot be the only check.
 */
export function isIsoWithTimezone(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(s);
    if (!m)
        return false;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = m[6] === undefined ? 0 : Number(m[6]);
    if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59)
        return false;
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (day < 1 || day > daysInMonth)
        return false;
    return Number.isFinite(Date.parse(s));
}
export function validateAssignmentArgs(raw) {
    const tool = 'create_human_assignment';
    if (!isPlainObject(raw))
        throw new Error(`${tool}: arguments must be an object`);
    rejectUnknownKeys(tool, raw, [
        'handoff_id', 'assignment_id', 'action_key', 'created_by', 'at', 'executor_label',
        'instructions', 'context', 'environment', 'expected_result', 'stop_conditions',
        'confirmation_requirements', 'risk_notes', 'due_at', 'supersedes',
    ]);
    if (raw.risk_notes === undefined)
        throw new Error(`${tool}: risk_notes is required (use an empty array when no risk is noted)`);
    const out = {
        handoff_id: reqString(tool, raw, 'handoff_id'),
        assignment_id: reqString(tool, raw, 'assignment_id'),
        action_key: reqString(tool, raw, 'action_key'),
        created_by: reqString(tool, raw, 'created_by'),
        at: reqString(tool, raw, 'at'),
        instructions: reqString(tool, raw, 'instructions'),
        risk_notes: validateRiskNotes(tool, raw.risk_notes),
    };
    const executorLabel = optString(tool, raw, 'executor_label');
    if (executorLabel !== undefined)
        out.executor_label = executorLabel;
    const context = optString(tool, raw, 'context');
    if (context !== undefined)
        out.context = context;
    const environment = optString(tool, raw, 'environment');
    if (environment !== undefined)
        out.environment = environment;
    const expected = optString(tool, raw, 'expected_result');
    if (expected !== undefined)
        out.expected_result = expected;
    const stops = optStringList(tool, raw, 'stop_conditions');
    if (stops !== undefined)
        out.stop_conditions = stops;
    const confs = optStringList(tool, raw, 'confirmation_requirements');
    if (confs !== undefined)
        out.confirmation_requirements = confs;
    const due = optString(tool, raw, 'due_at');
    if (due !== undefined) {
        if (!isIsoWithTimezone(due)) {
            throw new Error(`${tool}: due_at must be ISO 8601 with a timezone (e.g. 2026-10-30T12:00:00+08:00)`);
        }
        out.due_at = due;
    }
    const supersedes = optString(tool, raw, 'supersedes');
    if (supersedes !== undefined)
        out.supersedes = supersedes;
    return out;
}
export function validateClosureArgs(raw) {
    const tool = 'close_human_assignment';
    if (!isPlainObject(raw))
        throw new Error(`${tool}: arguments must be an object`);
    rejectUnknownKeys(tool, raw, ['handoff_id', 'assignment_id', 'closure_id', 'by', 'at', 'reason', 'note']);
    const reason = reqString(tool, raw, 'reason');
    if (!CLOSURE_REASONS.includes(reason)) {
        throw new Error(`${tool}: reason must be one of ${CLOSURE_REASONS.join(' | ')}`);
    }
    const out = {
        handoff_id: reqString(tool, raw, 'handoff_id'),
        assignment_id: reqString(tool, raw, 'assignment_id'),
        closure_id: reqString(tool, raw, 'closure_id'),
        by: reqString(tool, raw, 'by'),
        at: reqString(tool, raw, 'at'),
        reason: reason,
    };
    const note = optString(tool, raw, 'note');
    if (note !== undefined)
        out.note = note;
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
        'assignment_id', 'human_source',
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
    const assignmentId = optString(tool, r, 'assignment_id');
    if (r.human_source !== undefined) {
        if (assignmentId === undefined) {
            throw new Error(`${tool}: human_source requires assignment_id`);
        }
        validateHumanSource(tool, r.human_source);
    }
}
/** Stored-assignment shape validator for replay: mirrors validateAssignmentArgs plus the server fields. */
function validateReplayAssignment(a) {
    const tool = 'replay:human_assignment_created';
    rejectUnknownKeys(tool, a, [
        'handoff_id', 'assignment_id', 'action_key', 'created_by', 'at', 'executor_label',
        'instructions', 'context', 'environment', 'expected_result', 'stop_conditions',
        'confirmation_requirements', 'risk_notes', 'due_at', 'supersedes',
        'seq', 'manifest_digest', 'manifest', 'template_version',
    ]);
    reqString(tool, a, 'handoff_id');
    reqString(tool, a, 'assignment_id');
    reqString(tool, a, 'action_key');
    reqString(tool, a, 'created_by');
    reqString(tool, a, 'at');
    reqString(tool, a, 'instructions');
    optString(tool, a, 'executor_label');
    optString(tool, a, 'context');
    optString(tool, a, 'environment');
    optString(tool, a, 'expected_result');
    optStringList(tool, a, 'stop_conditions');
    optStringList(tool, a, 'confirmation_requirements');
    validateRiskNotes(tool, a.risk_notes);
    const due = optString(tool, a, 'due_at');
    if (due !== undefined && !isIsoWithTimezone(due)) {
        throw new Error(`${tool}: due_at must be ISO 8601 with a timezone`);
    }
    optString(tool, a, 'supersedes');
    reqString(tool, a, 'manifest_digest');
    if (typeof a.manifest !== 'string')
        throw new Error(`${tool}: manifest must be a string`);
    if (a.template_version !== 1)
        throw new Error(`${tool}: unsupported template_version ${JSON.stringify(a.template_version)}`);
}
/** Stored-closure shape validator for replay: mirrors validateClosureArgs plus seq. */
function validateReplayClosure(c) {
    const tool = 'replay:human_assignment_closed';
    rejectUnknownKeys(tool, c, ['handoff_id', 'assignment_id', 'closure_id', 'by', 'at', 'reason', 'note', 'seq']);
    reqString(tool, c, 'handoff_id');
    reqString(tool, c, 'assignment_id');
    reqString(tool, c, 'closure_id');
    reqString(tool, c, 'by');
    reqString(tool, c, 'at');
    if (!CLOSURE_REASONS.includes(c.reason)) {
        throw new Error(`${tool}: reason must be one of ${CLOSURE_REASONS.join(' | ')}`);
    }
    optString(tool, c, 'note');
}
/** The submitted-fields view of a stored assignment (what idempotency compares and the digest covers). */
function assignmentSubmittedFields(a) {
    const out = {
        handoff_id: a.handoff_id,
        assignment_id: a.assignment_id,
        action_key: a.action_key,
        created_by: a.created_by,
        at: a.at,
        instructions: a.instructions,
        risk_notes: a.risk_notes,
    };
    if (a.executor_label !== undefined)
        out.executor_label = a.executor_label;
    if (a.context !== undefined)
        out.context = a.context;
    if (a.environment !== undefined)
        out.environment = a.environment;
    if (a.expected_result !== undefined)
        out.expected_result = a.expected_result;
    if (a.stop_conditions !== undefined)
        out.stop_conditions = a.stop_conditions;
    if (a.confirmation_requirements !== undefined)
        out.confirmation_requirements = a.confirmation_requirements;
    if (a.due_at !== undefined)
        out.due_at = a.due_at;
    if (a.supersedes !== undefined)
        out.supersedes = a.supersedes;
    return out;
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
            assignments: [],
            closures: [],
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
    reportReceipt(rawInput) {
        const tool = 'report_receipt';
        // Boundary validation (same discipline as the HIL entries):
        // field rules — including the HIL human_source shape and its
        // assignment anchor — hold for in-process callers too, so a
        // live-written receipt always replays.
        const input = validateReceiptArgs(rawInput);
        const h = this.requireHandoff(tool, input.handoff_id);
        this.requireAction(tool, h, input.action_key);
        if (input.package_digest !== undefined && input.package_digest !== h.digest) {
            throw new Error(`${tool}: package_digest does not match this handoff's digest`);
        }
        if (input.assignment_id !== undefined) {
            const assignment = h.assignments.find((a) => a.assignment_id === input.assignment_id);
            if (!assignment) {
                throw new Error(`${tool}: unknown assignment_id for this handoff: ${input.assignment_id}`);
            }
            if (assignment.action_key !== input.action_key) {
                throw new Error(`${tool}: assignment "${input.assignment_id}" belongs to a different action`);
            }
            // Open or closed both accept the report: a late report about a
            // closed assignment is recorded against it, never redirected.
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
    /** Whether the assignment already has a closure recorded. */
    isClosed(h, assignmentId) {
        return h.closures.some((c) => c.assignment_id === assignmentId);
    }
    /** The currently open assignment for an action, if any (ledger rule: at most one). */
    openAssignmentFor(h, actionKey) {
        return h.assignments.find((a) => a.action_key === actionKey && !this.isClosed(h, a.assignment_id));
    }
    /**
     * Create a human assignment (HIL spec). The digest is recomputed
     * here from the submitted content fields — never taken from the
     * caller — and the manifest is produced by the caller's renderer
     * INSIDE this synchronous critical section (given the validated
     * input, the action, and the digest), then stored verbatim,
     * frozen. Idempotency is checked BEFORE any state validation: a
     * same-id, same-payload retry returns the existing record (with
     * its originally stored manifest; the renderer is not re-invoked)
     * even if the assignment has since been closed or superseded, or
     * another assignment is now open for the action.
     */
    createHumanAssignment(rawInput, render) {
        const tool = 'create_human_assignment';
        // Field validation at the storage boundary (not only in arg
        // parsing): a record the live store accepts must be one replay
        // accepts — invalid fields, unknown keys, or smuggled server
        // fields (seq / manifest_digest / manifest / template_version)
        // are rejected here, before any idempotency comparison.
        const input = validateAssignmentArgs(rawInput);
        try {
            assertJsonValue(input, 'assignment');
        }
        catch (e) {
            throw new Error(`${tool}: ${e.message}`);
        }
        const h = this.requireHandoff(tool, input.handoff_id);
        const action = this.requireAction(tool, h, input.action_key);
        const existing = h.assignments.find((a) => a.assignment_id === input.assignment_id);
        if (existing) {
            if (canonicalEqual(assignmentSubmittedFields(existing), input))
                return clone(existing);
            throw new Error(`${tool}: assignment_id "${input.assignment_id}" already recorded with a different payload`);
        }
        if (input.supersedes !== undefined) {
            const target = h.assignments.find((a) => a.assignment_id === input.supersedes);
            if (!target)
                throw new Error(`${tool}: supersedes references unknown assignment_id: ${input.supersedes}`);
            if (target.action_key !== input.action_key) {
                throw new Error(`${tool}: supersedes target ${input.supersedes} belongs to a different action`);
            }
        }
        const open = this.openAssignmentFor(h, input.action_key);
        if (open) {
            throw new Error(`${tool}: action already has an open assignment "${open.assignment_id}"; close it before creating another`);
        }
        const manifestDigest = assignmentDigest(input, action.source);
        // The renderer receives deep clones: nothing it does to its
        // arguments can alter the validated input that gets persisted
        // (a mutated input under the precomputed digest would produce a
        // record replay refuses).
        const rendering = render({ input: clone(input), action: clone(action), manifestDigest });
        try {
            assertJsonValue(rendering, 'rendering');
        }
        catch (e) {
            throw new Error(`${tool}: ${e.message}`);
        }
        if (typeof rendering.manifest !== 'string')
            throw new Error(`${tool}: manifest must be a string`);
        if (rendering.template_version !== 1) {
            throw new Error(`${tool}: unsupported template_version ${JSON.stringify(rendering.template_version)}`);
        }
        const stored = {
            ...clone(input),
            seq: this.peekSeq(h.handoff_id),
            manifest_digest: manifestDigest,
            manifest: rendering.manifest,
            template_version: rendering.template_version,
        };
        this.emit('human_assignment_created', { handoff_id: h.handoff_id, assignment: clone(stored) });
        this.lastSeq.set(h.handoff_id, stored.seq);
        h.assignments.push(stored);
        return clone(stored);
    }
    /**
     * Close a human assignment (HIL spec). Closure is a management
     * decision recorded as its own event; it asserts nothing about
     * execution. Idempotent retries (same closure_id, same payload)
     * return the existing closure even though the assignment is closed.
     */
    closeHumanAssignment(rawInput) {
        const tool = 'close_human_assignment';
        // Same storage-boundary validation as createHumanAssignment:
        // field rules (incl. the reason enum and unknown-key rejection)
        // apply here so live-written closures always replay.
        const input = validateClosureArgs(rawInput);
        try {
            assertJsonValue(input, 'closure');
        }
        catch (e) {
            throw new Error(`${tool}: ${e.message}`);
        }
        const h = this.requireHandoff(tool, input.handoff_id);
        const existing = h.closures.find((c) => c.closure_id === input.closure_id);
        if (existing) {
            const { seq: _seq, ...submitted } = existing;
            if (canonicalEqual(submitted, input))
                return clone(existing);
            throw new Error(`${tool}: closure_id "${input.closure_id}" already recorded with a different payload`);
        }
        const assignment = h.assignments.find((a) => a.assignment_id === input.assignment_id);
        if (!assignment)
            throw new Error(`${tool}: unknown assignment_id for this handoff: ${input.assignment_id}`);
        const prior = h.closures.find((c) => c.assignment_id === input.assignment_id);
        if (prior) {
            throw new Error(`${tool}: assignment "${input.assignment_id}" is already closed by closure "${prior.closure_id}"`);
        }
        const stored = { ...clone(input), seq: this.peekSeq(h.handoff_id) };
        this.emit('human_assignment_closed', { handoff_id: h.handoff_id, closure: clone(stored) });
        this.lastSeq.set(h.handoff_id, stored.seq);
        h.closures.push(stored);
        return clone(stored);
    }
    status(handoffId, opts = {}) {
        const now = opts.now ?? new Date();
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
        // HIL projection (spec: docs/protocols/hil-handoff.md 对账投影）.
        // Everything here is derived at query time; the record is the
        // stored assignment minus its manifest text (fetched separately).
        const assignments = h.assignments.map((a) => {
            const closure = h.closures.find((c) => c.assignment_id === a.assignment_id) ?? null;
            const { manifest: storedManifest, ...record } = a;
            return {
                record: clone(record),
                // The stored manifest text, verbatim, only when requested —
                // never re-rendered (renderer upgrades affect new assignments).
                ...(opts.includeManifests ? { manifest: storedManifest } : {}),
                projection: {
                    status: closure ? 'closed' : 'open',
                    closure: clone(closure),
                    overdue: !closure && a.due_at !== undefined && now.getTime() > Date.parse(a.due_at),
                    receipts: h.receipts
                        .filter((r) => r.assignment_id === a.assignment_id)
                        .map((r) => {
                        const entry = {
                            receipt_id: r.receipt_id,
                            attempt_id: r.attempt_id,
                            outcome: r.outcome,
                            at: r.at,
                            ...(r.human_source !== undefined ? { human_source: clone(r.human_source) } : {}),
                        };
                        return entry;
                    }),
                },
            };
        });
        // The handoff view never carries manifest text (either mode):
        // the text lives only in assignments[].manifest on request, so
        // the default response contains it nowhere. Storage is untouched.
        const handoffView = {
            ...clone(h),
            assignments: h.assignments.map((a) => {
                const { manifest: _m, ...rest } = clone(a);
                return rest;
            }),
        };
        return {
            handoff: handoffView,
            rollup: {
                per_action,
                counts: {
                    actions: h.actions.length,
                    reported_actions: per_action.filter((p) => p.reported).length,
                    receipts: h.receipts.length,
                    dispositions: h.dispositions.length,
                    assignments: assignments.length,
                    open_assignments: assignments.filter((e) => e.projection.status === 'open').length,
                    overdue_assignments: assignments.filter((e) => e.projection.overdue).length,
                },
            },
            assignments,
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
                            'assignments', 'closures',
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
                    // HIL: v0.4-era create payloads predate the assignments/
                    // closures fields — absent means empty. When present they
                    // must start empty, like dispositions/receipts.
                    if (h.assignments !== undefined && (!Array.isArray(h.assignments) || h.assignments.length > 0)) {
                        throw invalid(ev, 'handoff_created payload must start with empty assignments');
                    }
                    if (h.closures !== undefined && (!Array.isArray(h.closures) || h.closures.length > 0)) {
                        throw invalid(ev, 'handoff_created payload must start with empty closures');
                    }
                    if (h.assignments === undefined)
                        h.assignments = [];
                    if (h.closures === undefined)
                        h.closures = [];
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
                    if (receipt.assignment_id !== undefined) {
                        const linked = h.assignments.find((a) => a.assignment_id === receipt.assignment_id);
                        if (!linked) {
                            throw invalid(ev, `receipt references unknown assignment_id ${String(receipt.assignment_id)}`);
                        }
                        if (linked.action_key !== receipt.action_key) {
                            throw invalid(ev, 'receipt assignment_id belongs to a different action');
                        }
                    }
                    if (!isInt(receipt.seq) || receipt.seq <= (this.lastSeq.get(h.handoff_id) ?? 0)) {
                        throw invalid(ev, 'receipt seq is not an increasing integer');
                    }
                    h.receipts.push(clone(receipt));
                    this.lastSeq.set(h.handoff_id, receipt.seq);
                    break;
                }
                case 'human_assignment_created': {
                    const { handoff_id, assignment } = ev.payload ?? {};
                    const h = typeof handoff_id === 'string' ? this.byId.get(handoff_id) : undefined;
                    if (!h)
                        throw invalid(ev, `human_assignment_created references unknown handoff ${String(handoff_id)}`);
                    if (!isPlainObject(assignment)) {
                        throw invalid(ev, 'human_assignment_created payload is not a well-formed assignment');
                    }
                    try {
                        validateReplayAssignment(assignment);
                    }
                    catch (e) {
                        throw invalid(ev, e.message);
                    }
                    if (assignment.handoff_id !== handoff_id) {
                        throw invalid(ev, 'human_assignment_created assignment handoff_id does not match the event payload');
                    }
                    const action = h.actions.find((a) => a.action_key === assignment.action_key);
                    if (!action) {
                        throw invalid(ev, `assignment references unknown action_key ${String(assignment.action_key)}`);
                    }
                    // Duplicate key is (handoff_id, kind, id): ids are only
                    // unique within a handoff, and the log is shared.
                    if (h.assignments.some((a) => a.assignment_id === assignment.assignment_id)) {
                        throw invalid(ev, `duplicate assignment_id ${assignment.assignment_id}`);
                    }
                    const stored = clone(assignment);
                    if (assignmentDigest(assignmentSubmittedFields(stored), action.source) !== stored.manifest_digest) {
                        throw invalid(ev, 'assignment manifest_digest does not match its submitted content');
                    }
                    if (stored.supersedes !== undefined) {
                        const target = h.assignments.find((a) => a.assignment_id === stored.supersedes);
                        if (!target)
                            throw invalid(ev, `assignment supersedes unknown assignment_id ${stored.supersedes}`);
                        if (target.action_key !== stored.action_key) {
                            throw invalid(ev, 'assignment supersedes an assignment of a different action');
                        }
                    }
                    if (this.openAssignmentFor(h, stored.action_key)) {
                        throw invalid(ev, `second open assignment for action ${stored.action_key}`);
                    }
                    if (!isInt(assignment.seq) || assignment.seq <= (this.lastSeq.get(h.handoff_id) ?? 0)) {
                        throw invalid(ev, 'assignment seq is not an increasing integer');
                    }
                    h.assignments.push(stored);
                    this.lastSeq.set(h.handoff_id, stored.seq);
                    break;
                }
                case 'human_assignment_closed': {
                    const { handoff_id, closure } = ev.payload ?? {};
                    const h = typeof handoff_id === 'string' ? this.byId.get(handoff_id) : undefined;
                    if (!h)
                        throw invalid(ev, `human_assignment_closed references unknown handoff ${String(handoff_id)}`);
                    if (!isPlainObject(closure)) {
                        throw invalid(ev, 'human_assignment_closed payload is not a well-formed closure');
                    }
                    try {
                        validateReplayClosure(closure);
                    }
                    catch (e) {
                        throw invalid(ev, e.message);
                    }
                    if (closure.handoff_id !== handoff_id) {
                        throw invalid(ev, 'human_assignment_closed closure handoff_id does not match the event payload');
                    }
                    if (!h.assignments.some((a) => a.assignment_id === closure.assignment_id)) {
                        throw invalid(ev, `closure references unknown assignment_id ${String(closure.assignment_id)}`);
                    }
                    if (h.closures.some((c) => c.closure_id === closure.closure_id)) {
                        throw invalid(ev, `duplicate closure_id ${closure.closure_id}`);
                    }
                    if (h.closures.some((c) => c.assignment_id === closure.assignment_id)) {
                        throw invalid(ev, `assignment ${String(closure.assignment_id)} is closed twice`);
                    }
                    if (!isInt(closure.seq) || closure.seq <= (this.lastSeq.get(h.handoff_id) ?? 0)) {
                        throw invalid(ev, 'closure seq is not an increasing integer');
                    }
                    h.closures.push(clone(closure));
                    this.lastSeq.set(h.handoff_id, closure.seq);
                    break;
                }
                default:
                    throw invalid(ev, `unknown event kind ${String(ev.kind)}`);
            }
        }
        this.seqGlobal = lastGlobal;
    }
}
