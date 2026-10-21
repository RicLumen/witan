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
import type { Job } from '../mcp/jobs.js';
import { assertJsonValue, canonicalEqual, snapshotDigest } from './digest.js';
import {
  DIGEST_VERSION,
  type DecisionSnapshot, type DispositionInput, type DispositionKind, type Handoff,
  type HandoffAction, type HandoffStatus, type ReceiptInput, type ReceiptOutcome,
  type StoredDisposition, type StoredReceipt,
} from './types.js';

const DISPOSITIONS: readonly string[] = ['accepted', 'declined', 'deferred', 'needs_human'];
const OUTCOMES: readonly string[] = ['succeeded', 'failed', 'partial', 'unknown'];

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function rejectUnknownKeys(tool: string, obj: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new Error(`${tool}: unknown field "${key}"`);
  }
}

function reqString(tool: string, obj: Record<string, unknown>, field: string): string {
  const v = obj[field];
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${tool}: ${field} must be a non-empty string`);
  return v;
}

function optString(tool: string, obj: Record<string, unknown>, field: string): string | undefined {
  const v = obj[field];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`${tool}: ${field} must be a string when provided (null is not treated as absent)`);
  return v;
}

export function validateCreateHandoffArgs(raw: unknown): { job_id: string } {
  const tool = 'create_handoff';
  if (!isPlainObject(raw)) throw new Error(`${tool}: arguments must be an object`);
  rejectUnknownKeys(tool, raw, ['job_id']);
  return { job_id: reqString(tool, raw, 'job_id') };
}

export function validateStatusArgs(raw: unknown): { handoff_id: string } {
  const tool = 'handoff_status';
  if (!isPlainObject(raw)) throw new Error(`${tool}: arguments must be an object`);
  rejectUnknownKeys(tool, raw, ['handoff_id']);
  return { handoff_id: reqString(tool, raw, 'handoff_id') };
}

export interface AddHostActionInput {
  handoff_id: string;
  source_action_id: string;
  source: Record<string, unknown>;
  host: string;
}

export function validateAddHostActionArgs(raw: unknown): AddHostActionInput {
  const tool = 'add_host_action';
  if (!isPlainObject(raw)) throw new Error(`${tool}: arguments must be an object`);
  rejectUnknownKeys(tool, raw, ['handoff_id', 'source_action_id', 'source', 'host']);
  const source = raw.source;
  if (!isPlainObject(source)) throw new Error(`${tool}: source must be an object (the host action's content)`);
  try {
    assertJsonValue(source, 'source');
  } catch (e) {
    throw new Error(`${tool}: ${(e as Error).message}`);
  }
  return {
    handoff_id: reqString(tool, raw, 'handoff_id'),
    source_action_id: reqString(tool, raw, 'source_action_id'),
    source: clone(source),
    host: reqString(tool, raw, 'host'),
  };
}

export function validateDispositionArgs(raw: unknown): DispositionInput {
  const tool = 'report_disposition';
  if (!isPlainObject(raw)) throw new Error(`${tool}: arguments must be an object`);
  rejectUnknownKeys(tool, raw, ['handoff_id', 'disposition_id', 'action_key', 'disposition', 'host', 'at', 'note']);
  const disposition = reqString(tool, raw, 'disposition');
  if (!DISPOSITIONS.includes(disposition)) {
    throw new Error(`${tool}: disposition must be one of ${DISPOSITIONS.join(' | ')}`);
  }
  const out: DispositionInput = {
    handoff_id: reqString(tool, raw, 'handoff_id'),
    disposition_id: reqString(tool, raw, 'disposition_id'),
    action_key: reqString(tool, raw, 'action_key'),
    disposition: disposition as DispositionKind,
    host: reqString(tool, raw, 'host'),
    at: reqString(tool, raw, 'at'),
  };
  const note = optString(tool, raw, 'note');
  if (note !== undefined) out.note = note;
  return out;
}

export function validateReceiptArgs(raw: unknown): ReceiptInput {
  const tool = 'report_receipt';
  if (!isPlainObject(raw)) throw new Error(`${tool}: arguments must be an object`);
  rejectUnknownKeys(tool, raw, [
    'handoff_id', 'receipt_id', 'package_digest', 'action_key', 'attempt_id',
    'host', 'at', 'outcome', 'summary', 'evidence', 'verification',
  ]);
  const outcome = reqString(tool, raw, 'outcome');
  if (!OUTCOMES.includes(outcome)) {
    throw new Error(`${tool}: outcome must be one of ${OUTCOMES.join(' | ')}`);
  }
  if (!Array.isArray(raw.evidence)) throw new Error(`${tool}: evidence must be an array (possibly empty)`);
  const evidence = raw.evidence.map((e, i) => {
    if (!isPlainObject(e)) throw new Error(`${tool}: evidence[${i}] must be an object`);
    rejectUnknownKeys(tool, e, ['kind', 'ref', 'note']);
    const item: { kind: string; ref: string; note?: string } = {
      kind: reqString(tool, e, 'kind'),
      ref: reqString(tool, e, 'ref'),
    };
    const note = optString(tool, e, 'note');
    if (note !== undefined) item.note = note;
    return item;
  });
  const out: ReceiptInput = {
    handoff_id: reqString(tool, raw, 'handoff_id'),
    receipt_id: reqString(tool, raw, 'receipt_id'),
    action_key: reqString(tool, raw, 'action_key'),
    attempt_id: reqString(tool, raw, 'attempt_id'),
    host: reqString(tool, raw, 'host'),
    at: reqString(tool, raw, 'at'),
    outcome: outcome as ReceiptOutcome,
    evidence,
  };
  const digest = optString(tool, raw, 'package_digest');
  if (digest !== undefined) out.package_digest = digest;
  const summary = optString(tool, raw, 'summary');
  if (summary !== undefined) out.summary = summary;
  if (raw.verification !== undefined) {
    if (!isPlainObject(raw.verification)) throw new Error(`${tool}: verification must be an object when provided`);
    rejectUnknownKeys(tool, raw.verification, ['method', 'by']);
    out.verification = {
      method: reqString(tool, raw.verification, 'method'),
      by: reqString(tool, raw.verification, 'by'),
    };
  }
  return out;
}

/** Build the frozen decision snapshot from a job's materialized result. Throws when no result exists yet. */
export function snapshotFromJob(job: Job): DecisionSnapshot {
  let snapshot: DecisionSnapshot;
  if (job.resultV2) {
    snapshot = {
      digest_version: DIGEST_VERSION,
      protocol: 'v2',
      native_status: job.resultV2.status,
      actions: clone(job.resultV2.action_items) as unknown as Record<string, unknown>[],
    };
  } else if (job.result) {
    snapshot = {
      digest_version: DIGEST_VERSION,
      protocol: 'v1',
      native_status: job.result.status,
      actions: clone(job.result.actionItems) as unknown as Record<string, unknown>[],
    };
  } else {
    throw new Error(`create_handoff: job ${job.id} has no materialized result yet (status: ${job.status})`);
  }
  // The snapshot must be plain JSON: anything else would make the
  // digest and payload comparisons lie (see assertJsonValue).
  assertJsonValue(snapshot.actions, 'snapshot.actions');
  return snapshot;
}

export class HandoffStore {
  private byId = new Map<string, Handoff>();
  private byJob = new Map<string, string>();
  private lastSeq = new Map<string, number>();

  private nextSeq(handoffId: string): number {
    const next = (this.lastSeq.get(handoffId) ?? 0) + 1;
    this.lastSeq.set(handoffId, next);
    return next;
  }

  private requireHandoff(tool: string, handoffId: string): Handoff {
    const h = this.byId.get(handoffId);
    if (!h) throw new Error(`${tool}: unknown handoff_id: ${handoffId}`);
    return h;
  }

  private requireAction(tool: string, h: Handoff, actionKey: string): HandoffAction {
    const a = h.actions.find((x) => x.action_key === actionKey);
    if (!a) throw new Error(`${tool}: unknown action_key for this handoff: ${actionKey}`);
    return a;
  }

  /** One handoff per job; repeat calls return the existing handoff — checked BEFORE the job lookup, so eviction is safe. */
  createHandoff(getJob: (id: string) => Job | undefined, jobId: string): Handoff {
    const existing = this.byJob.get(jobId);
    if (existing) return clone(this.byId.get(existing)!);
    const job = getJob(jobId);
    if (!job) throw new Error(`create_handoff: unknown job_id: ${jobId}`);
    const snapshot = snapshotFromJob(job);
    const handoffId = 'h_' + randomUUID();
    const actions: HandoffAction[] = snapshot.actions.map((action) => {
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
    const handoff: Handoff = {
      handoff_id: handoffId,
      created_at: new Date().toISOString(),
      job_id: jobId,
      digest: snapshotDigest(snapshot),
      snapshot,
      actions,
      dispositions: [],
      receipts: [],
    };
    this.byId.set(handoffId, handoff);
    this.byJob.set(jobId, handoffId);
    return clone(handoff);
  }

  addHostAction(input: AddHostActionInput): HandoffAction {
    const tool = 'add_host_action';
    // Enforce at the storage boundary too, not only in arg validation:
    // direct in-process callers must not smuggle non-JSON sources in.
    try {
      assertJsonValue(input.source, 'source');
    } catch (e) {
      throw new Error(`${tool}: ${(e as Error).message}`);
    }
    const h = this.requireHandoff(tool, input.handoff_id);
    const key = `${h.handoff_id}:host:${input.source_action_id}`;
    const existing = h.actions.find((a) => a.action_key === key);
    if (existing) {
      const submitted = { source_action_id: existing.source_action_id, source: existing.source, host: existing.added_by };
      const incoming = { source_action_id: input.source_action_id, source: input.source, host: input.host };
      if (canonicalEqual(submitted, incoming)) return clone(existing);
      throw new Error(`${tool}: host action "${input.source_action_id}" already exists with a different payload`);
    }
    const action: HandoffAction = {
      action_key: key,
      source_action_id: input.source_action_id,
      host_added: true,
      source: clone(input.source),
      added_by: input.host,
      added_seq: this.nextSeq(h.handoff_id),
    };
    h.actions.push(action);
    return clone(action);
  }

  reportDisposition(input: DispositionInput): StoredDisposition {
    const tool = 'report_disposition';
    const h = this.requireHandoff(tool, input.handoff_id);
    this.requireAction(tool, h, input.action_key);
    const existing = h.dispositions.find((d) => d.disposition_id === input.disposition_id);
    if (existing) {
      const { seq: _seq, ...submitted } = existing;
      if (canonicalEqual(submitted, input)) return clone(existing);
      throw new Error(`${tool}: disposition_id "${input.disposition_id}" already recorded with a different payload`);
    }
    const stored: StoredDisposition = { ...clone(input), seq: this.nextSeq(h.handoff_id) };
    h.dispositions.push(stored);
    return clone(stored);
  }

  reportReceipt(input: ReceiptInput): StoredReceipt {
    const tool = 'report_receipt';
    const h = this.requireHandoff(tool, input.handoff_id);
    this.requireAction(tool, h, input.action_key);
    if (input.package_digest !== undefined && input.package_digest !== h.digest) {
      throw new Error(`${tool}: package_digest does not match this handoff's digest`);
    }
    const existing = h.receipts.find((r) => r.receipt_id === input.receipt_id);
    if (existing) {
      const { seq: _seq, ...submitted } = existing;
      if (canonicalEqual(submitted, input)) return clone(existing);
      throw new Error(`${tool}: receipt_id "${input.receipt_id}" already recorded with a different payload`);
    }
    const attemptClash = h.receipts.find((r) => r.action_key === input.action_key && r.attempt_id === input.attempt_id);
    if (attemptClash) {
      throw new Error(`${tool}: attempt_id "${input.attempt_id}" already has a receipt for this action`);
    }
    const stored: StoredReceipt = { ...clone(input), seq: this.nextSeq(h.handoff_id) };
    h.receipts.push(stored);
    return clone(stored);
  }

  status(handoffId: string): HandoffStatus {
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
}
