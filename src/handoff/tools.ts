/**
 * MCP tool surface for the handoff & receipts protocol.
 * Handlers are thin: strict validation, then a synchronous store call.
 */
import type { Job } from '../mcp/jobs.js';
import {
  HandoffStore, validateAddHostActionArgs, validateCreateHandoffArgs,
  validateDispositionArgs, validateReceiptArgs, validateStatusArgs,
} from './store.js';

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const ACTION_KEY_PROP = {
  type: 'string',
  description: 'The action_key from the handoff (native: <handoff>:native:<id>, host-added: <handoff>:host:<id>).',
};

export const HANDOFF_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'create_handoff',
    description:
      'Create (or return the existing) handoff for a finished deliberation job. The handoff freezes a ' +
      'digest-bound snapshot of the decision package so execution outcomes can be reported and reconciled ' +
      'against it. One handoff per job. Witan never executes anything — this is accounting only.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'A deliberation job_id with a materialized result.' } },
      required: ['job_id'],
    },
  },
  {
    name: 'add_host_action',
    description:
      'Append a host-originated action to a handoff (marked host_added, kept outside the decision-package ' +
      'digest, so it stays distinguishable from deliberated actions).',
    inputSchema: {
      type: 'object',
      properties: {
        handoff_id: { type: 'string' },
        source_action_id: { type: 'string', description: 'Host-chosen id, unique among host actions in this handoff.' },
        source: { type: 'object', description: 'The action content (free-form object, e.g. { text, owner }).' },
        host: { type: 'string', description: 'Self-asserted host identity (e.g. "codex").' },
      },
      required: ['handoff_id', 'source_action_id', 'source', 'host'],
    },
  },
  {
    name: 'report_disposition',
    description:
      'Record how the host disposes of one handed-off action: accepted | declined | deferred | needs_human. ' +
      'Append-only; the latest by arrival is the current disposition. Recording a disposition starts no work.',
    inputSchema: {
      type: 'object',
      properties: {
        handoff_id: { type: 'string' },
        disposition_id: { type: 'string', description: 'Unique within this handoff; identical retries are idempotent.' },
        action_key: ACTION_KEY_PROP,
        disposition: { type: 'string', enum: ['accepted', 'declined', 'deferred', 'needs_human'] },
        host: { type: 'string' },
        at: { type: 'string', description: 'Host timestamp (recorded, never used for ordering).' },
        note: { type: 'string' },
      },
      required: ['handoff_id', 'disposition_id', 'action_key', 'disposition', 'host', 'at'],
    },
  },
  {
    name: 'report_receipt',
    description:
      'Report the outcome of one execution attempt for a handed-off action. One receipt per attempt, sent when ' +
      'the attempt concludes. Outcomes are host claims (succeeded | failed | partial | unknown); witan does ' +
      'not verify them. A receipt never implies or changes the disposition.',
    inputSchema: {
      type: 'object',
      properties: {
        handoff_id: { type: 'string' },
        receipt_id: { type: 'string', description: 'Unique within this handoff; identical retries are idempotent.' },
        package_digest: { type: 'string', description: 'Optional echo of the handoff digest; rejected on mismatch.' },
        action_key: ACTION_KEY_PROP,
        attempt_id: { type: 'string', description: 'Unique per action; one receipt per attempt.' },
        host: { type: 'string' },
        at: { type: 'string' },
        outcome: { type: 'string', enum: ['succeeded', 'failed', 'partial', 'unknown'] },
        summary: { type: 'string' },
        evidence: {
          type: 'array',
          items: {
            type: 'object',
            properties: { kind: { type: 'string' }, ref: { type: 'string' }, note: { type: 'string' } },
            required: ['kind', 'ref'],
          },
        },
        verification: {
          type: 'object',
          properties: { method: { type: 'string' }, by: { type: 'string' } },
          required: ['method', 'by'],
          description: 'The host\'s own verification claim (method + who verified).',
        },
      },
      required: ['handoff_id', 'receipt_id', 'action_key', 'attempt_id', 'host', 'at', 'outcome', 'evidence'],
    },
  },
  {
    name: 'handoff_status',
    description:
      'Return the full handoff record (snapshot, actions, dispositions, receipts with seq) plus a per-action ' +
      'reconciliation rollup. Rollup states describe what the host has reported — an action with no report is ' +
      'unreported, which does not mean unexecuted.',
    inputSchema: {
      type: 'object',
      properties: { handoff_id: { type: 'string' } },
      required: ['handoff_id'],
    },
  },
];

export function buildHandoffTools(
  store: HandoffStore,
  getJob: (id: string) => Job | undefined,
  opts: { persistenceAnnotation?: () => 'volatile' | 'failed' | undefined } = {}
): { definition: ToolDefinition; handler: (args: Record<string, unknown>) => Promise<unknown> }[] {
  const byName = new Map(HANDOFF_TOOL_DEFINITIONS.map((d) => [d.name, d]));
  const annotate = (result: unknown): unknown => {
    const ann = opts.persistenceAnnotation?.();
    if (ann && typeof result === 'object' && result !== null && !Array.isArray(result)) {
      return { ...(result as Record<string, unknown>), persistence: ann };
    }
    return result;
  };
  const tool = (name: string, handler: (args: Record<string, unknown>) => unknown) => ({
    definition: byName.get(name)!,
    // P2-4: the persistence annotation rides on error responses too —
    // a failed append (health failed) or a validation throw must not
    // come back as a bare { error } with the mode unknown.
    handler: async (args: Record<string, unknown>) => {
      try {
        return annotate(await handler(args));
      } catch (err) {
        const ann = opts.persistenceAnnotation?.();
        if (ann && typeof err === 'object' && err !== null) {
          (err as { persistence?: string }).persistence = ann;
        }
        throw err;
      }
    },
  });
  return [
    tool('create_handoff', (args) => {
      const { job_id } = validateCreateHandoffArgs(args);
      return store.createHandoff(getJob, job_id);
    }),
    tool('add_host_action', (args) => store.addHostAction(validateAddHostActionArgs(args))),
    tool('report_disposition', (args) => store.reportDisposition(validateDispositionArgs(args))),
    tool('report_receipt', (args) => store.reportReceipt(validateReceiptArgs(args))),
    tool('handoff_status', (args) => store.status(validateStatusArgs(args).handoff_id)),
  ];
}
