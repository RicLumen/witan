/**
 * Append-only handoff event log (spec: docs/architecture/persistence.md).
 *
 * Framing is part of the commit format: one event per line, every
 * committed line ends with '\n'. Bytes after the last complete line
 * are an uncommitted torn tail (even if they happen to parse) — they
 * are truncated at startup, under the writer lock, before any new
 * append is accepted. A complete (newline-terminated) line that does
 * not parse or is structurally invalid is corruption, not a torn
 * tail: startup fails and the file is left untouched.
 *
 * This module owns framing only; semantic validation of the event
 * history (references, sequences, store invariants) lives with the
 * handoff store's replay.
 */
import { existsSync, readFileSync } from 'node:fs';
import type {
  Handoff, HandoffAction, StoredAssignment, StoredClosure, StoredDisposition, StoredReceipt,
} from '../handoff/types.js';
import { appendLineSync, truncateToSync } from './durable-fs.js';

export type HandoffEvent =
  | { v: 1; seq_global: number; at: string; kind: 'handoff_created'; payload: { handoff: Handoff } }
  | { v: 1; seq_global: number; at: string; kind: 'host_action_added'; payload: { handoff_id: string; action: HandoffAction } }
  | { v: 1; seq_global: number; at: string; kind: 'disposition_recorded'; payload: { handoff_id: string; disposition: StoredDisposition } }
  | { v: 1; seq_global: number; at: string; kind: 'receipt_recorded'; payload: { handoff_id: string; receipt: StoredReceipt } }
  | { v: 1; seq_global: number; at: string; kind: 'human_assignment_created'; payload: { handoff_id: string; assignment: StoredAssignment } }
  | { v: 1; seq_global: number; at: string; kind: 'human_assignment_closed'; payload: { handoff_id: string; closure: StoredClosure } };

const KINDS: ReadonlySet<string> = new Set([
  'handoff_created', 'host_action_added', 'disposition_recorded', 'receipt_recorded',
  'human_assignment_created', 'human_assignment_closed',
]);

export interface CommittedLog {
  events: HandoffEvent[];
  /** Bytes past the last committed boundary (an uncommitted torn tail). */
  tornBytes: number;
  /** Byte offset of the end of the last committed line. */
  committedBytes: number;
}

function structuralError(lineNo: number, detail: string): Error {
  return new Error(`handoffs.jsonl: corrupt event at line ${lineNo} (${detail}); refusing to start — the file was not modified`);
}

function parseEventLine(line: string, lineNo: number): HandoffEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw structuralError(lineNo, `invalid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw structuralError(lineNo, 'event is not an object');
  }
  const ev = parsed as Record<string, unknown>;
  if (ev.v !== 1) {
    throw new Error(
      `handoffs.jsonl: unsupported event version ${JSON.stringify(ev.v)} at line ${lineNo} (this build supports v=1); refusing to modify the file`
    );
  }
  if (typeof ev.kind !== 'string' || !KINDS.has(ev.kind)) {
    throw structuralError(lineNo, `unknown event kind ${JSON.stringify(ev.kind)}`);
  }
  if (typeof ev.seq_global !== 'number' || typeof ev.at !== 'string' ||
      typeof ev.payload !== 'object' || ev.payload === null) {
    throw structuralError(lineNo, 'event envelope is missing seq_global/at/payload');
  }
  return parsed as HandoffEvent;
}

/** Read only the committed prefix of the log. Never modifies the file. */
export function readCommittedLog(path: string): CommittedLog {
  if (!existsSync(path)) return { events: [], tornBytes: 0, committedBytes: 0 };
  const buf = readFileSync(path);
  const events: HandoffEvent[] = [];
  let offset = 0;
  let lineNo = 0;
  while (offset < buf.length) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) break; // unterminated tail — uncommitted by framing rule
    lineNo++;
    const line = buf.subarray(offset, nl).toString('utf8');
    events.push(parseEventLine(line, lineNo));
    offset = nl + 1;
  }
  return { events, tornBytes: buf.length - offset, committedBytes: offset };
}

export class HandoffLog {
  private constructor(private readonly path: string) {}

  /**
   * Open the log for appending. A torn tail is truncated (repaired)
   * before the log accepts writes; corruption of a complete line
   * throws and leaves the file untouched.
   */
  static open(path: string, onDiagnostic: (msg: string) => void = () => {}): { log: HandoffLog; committed: CommittedLog } {
    const committed = readCommittedLog(path);
    if (committed.tornBytes > 0) {
      truncateToSync(path, committed.committedBytes);
      onDiagnostic(
        `handoffs.jsonl: truncated ${committed.tornBytes} uncommitted byte(s) of a torn tail; ` +
        `${committed.events.length} committed event(s) kept`
      );
    }
    return { log: new HandoffLog(path), committed };
  }

  append(event: HandoffEvent): void {
    appendLineSync(this.path, JSON.stringify(event) + '\n');
  }
}
