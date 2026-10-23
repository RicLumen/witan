/**
 * Manifest renderer (HIL spec: docs/protocols/hil-handoff.md).
 *
 * Renders the frozen assignment content into the human-readable
 * Markdown manifest, template version 1. The renderer is a pure,
 * deterministic function: the same frozen content always produces
 * byte-identical text. The text is stored verbatim at creation and
 * never re-rendered — later template versions only affect new
 * assignments. The manifest contains ONLY the frozen zone: no open/
 * closed state, no overdue flag, no receipts (those live in the
 * status projection).
 */
import type { HandoffAction, HumanAssignmentInput, RiskSource } from './types.js';
import { MANIFEST_TEMPLATE_VERSION } from './types.js';

const RISK_SOURCE_LABELS: Record<RiskSource, string> = {
  deliberation: 'raised in deliberation',
  host: 'noted by the host',
  unassessed: 'UNASSESSED — not yet evaluated',
};

const ACTION_TEXT_KEYS = ['title', 'text', 'detail', 'owner', 'verification'] as const;

/**
 * Pretty JSON with object keys recursively sorted (arrays keep
 * order), so the rendering depends only on the frozen CONTENT, never
 * on the key order of the submitted objects. Objects are rebuilt via
 * Object.fromEntries, which defines own data properties — a key
 * like "__proto__" survives as content instead of hitting the
 * prototype setter and vanishing.
 */
function sortedJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v: unknown) => {
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        const entries = Object.entries(v as Record<string, unknown>);
        entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return Object.fromEntries(entries);
      }
      return v;
    },
    2,
  );
}

function renderActionSource(source: Record<string, unknown>): string[] {
  const lines: string[] = [];
  // Known text keys render as lines in a FIXED key order.
  for (const k of ACTION_TEXT_KEYS) {
    const v = source[k];
    if (typeof v === 'string') lines.push(`- ${k}: ${v}`);
  }
  const rest = Object.fromEntries(
    Object.entries(source).filter(
      ([k, v]) => !((ACTION_TEXT_KEYS as readonly string[]).includes(k) && typeof v === 'string'),
    ),
  );
  if (Object.keys(rest).length > 0) {
    lines.push('```json');
    lines.push(sortedJson(rest));
    lines.push('```');
  }
  if (lines.length === 0) lines.push('(no action content)');
  return lines;
}

export function renderManifest(
  input: HumanAssignmentInput,
  action: HandoffAction,
  manifestDigest: string,
): { manifest: string; template_version: number } {
  const out: string[] = [];
  out.push('# Human Task Manifest');
  out.push('');
  out.push(`- Assignment: ${input.assignment_id}`);
  out.push(`- Handoff: ${input.handoff_id}`);
  out.push(`- Action: ${input.action_key}`);
  out.push(`- Content digest (manifest_digest): ${manifestDigest}`);
  out.push(`- Template version: ${MANIFEST_TEMPLATE_VERSION}`);
  out.push(`- Created by: ${input.created_by} (host)`);
  if (input.executor_label !== undefined) out.push(`- Executor label (self-reported): ${input.executor_label}`);
  if (input.due_at !== undefined) out.push(`- Due: ${input.due_at}`);
  if (input.supersedes !== undefined) out.push(`- Supersedes assignment: ${input.supersedes}`);
  out.push('');
  out.push('## Task');
  out.push('');
  out.push(...renderActionSource(action.source));
  out.push('');
  out.push('## Instructions');
  out.push('');
  out.push(input.instructions);
  if (input.context !== undefined) {
    out.push('');
    out.push('## Context');
    out.push('');
    out.push(input.context);
  }
  if (input.environment !== undefined) {
    out.push('');
    out.push('## Environment');
    out.push('');
    out.push(input.environment);
  }
  out.push('');
  out.push('## Stop conditions');
  out.push('');
  if (input.stop_conditions !== undefined && input.stop_conditions.length > 0) {
    for (const s of input.stop_conditions) out.push(`- ${s}`);
  } else {
    out.push('None specified.');
  }
  out.push('');
  out.push('## Risks');
  out.push('');
  if (input.risk_notes.length === 0) {
    out.push('The host recorded no risk notes for this task. This does not mean the task is low-risk.');
  } else {
    for (const n of input.risk_notes) {
      out.push(`- [${RISK_SOURCE_LABELS[n.source]}] ${n.category}: ${n.detail}`);
    }
  }
  if (input.expected_result !== undefined) {
    out.push('');
    out.push('## Expected result');
    out.push('');
    out.push(input.expected_result);
  }
  out.push('');
  out.push('## Confirmations');
  out.push('');
  if (input.confirmation_requirements !== undefined && input.confirmation_requirements.length > 0) {
    out.push('Confirm each item before you start:');
    out.push('');
    for (const c of input.confirmation_requirements) out.push(`- [ ] ${c}`);
  } else {
    out.push('No pre-execution confirmations were specified for this task.');
  }
  out.push('');
  out.push('## Report back');
  out.push('');
  out.push('Report the outcome to the host who gave you this manifest, including:');
  out.push('');
  out.push('- What was done');
  out.push('- What was not done');
  out.push('- Whether the outcome is certain');
  out.push('- Evidence references (photos, documents, system records), if any');
  out.push('');
  out.push('## Authorization');
  out.push('');
  out.push(
    'This manifest is a task handover note. It is not an authorization, and it does not replace any ' +
    'permission, approval, or credential you need — authorization always comes from the host or your ' +
    'organization. It does not verify anyone\'s identity. Do only what this manifest describes; if the ' +
    'real situation differs from this description, stop and report back instead of widening the scope.'
  );
  out.push('');
  out.push('## Note for the host (re-assignment)');
  out.push('');
  out.push(
    'Before re-assigning this task, check the reports already received and any outcome still unknown. ' +
    'A manifest can be forwarded more than once; the one-open-assignment rule is bookkeeping, not a ' +
    'guarantee that only one person is acting on it.'
  );
  out.push('');
  return { manifest: out.join('\n'), template_version: MANIFEST_TEMPLATE_VERSION };
}
