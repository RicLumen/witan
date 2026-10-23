import { validateAddHostActionArgs, validateAssignmentArgs, validateClosureArgs, validateCreateHandoffArgs, validateDispositionArgs, validateReceiptArgs, validateStatusArgs, } from './store.js';
import { renderManifest } from './manifest.js';
const ACTION_KEY_PROP = {
    type: 'string',
    description: 'The action_key from the handoff (native: <handoff>:native:<id>, host-added: <handoff>:host:<id>).',
};
export const HANDOFF_TOOL_DEFINITIONS = [
    {
        name: 'create_handoff',
        description: 'Create (or return the existing) handoff for a finished deliberation job. The handoff freezes a ' +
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
        description: 'Append a host-originated action to a handoff (marked host_added, kept outside the decision-package ' +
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
        description: 'Record how the host disposes of one handed-off action: accepted | declined | deferred | needs_human. ' +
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
        description: 'Report the outcome of one execution attempt for a handed-off action. One receipt per attempt, sent when ' +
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
                assignment_id: {
                    type: 'string',
                    description: 'Optional: link this report to a human assignment of the same action (HIL). Late reports against a closed assignment are recorded against it.',
                },
                human_source: {
                    type: 'object',
                    properties: {
                        executor_label: { type: 'string', description: 'The executor\'s self-reported label, relayed by the host.' },
                        via: { type: 'string', enum: ['human_feedback', 'host_observation'] },
                        confirmations_completed: { type: 'boolean', description: 'Whether the executor completed the assignment\'s pre-execution confirmations. Omit for unknown; false is recorded, never a rejection reason.' },
                        note: { type: 'string' },
                    },
                    required: ['via'],
                    additionalProperties: false,
                    description: 'Provenance of a human-originated report, as relayed by the host. Requires assignment_id; recorded verbatim, never verified by witan.',
                },
            },
            required: ['handoff_id', 'receipt_id', 'action_key', 'attempt_id', 'host', 'at', 'outcome', 'evidence'],
        },
    },
    {
        name: 'create_human_assignment',
        description: 'Create a human assignment for one handoff action the host cannot carry out itself (HIL): witan renders ' +
            'a frozen Markdown manifest for the host to relay to a person through its own channels. Witan never ' +
            'contacts anyone and never delivers the manifest. One open assignment per action; changing scope means ' +
            'closing this assignment and creating a superseding one. Returns the stored record including the manifest text.',
        inputSchema: {
            type: 'object',
            properties: {
                handoff_id: { type: 'string' },
                assignment_id: { type: 'string', description: 'Unique within this handoff; identical retries are idempotent.' },
                action_key: ACTION_KEY_PROP,
                created_by: { type: 'string', description: 'Self-asserted host identity.' },
                at: { type: 'string', description: 'Host timestamp (recorded, never used for ordering).' },
                executor_label: { type: 'string', description: 'The intended executor\'s self-reported label (not an identity).' },
                instructions: { type: 'string', description: 'What the person should do, in plain language.' },
                context: { type: 'string' },
                environment: { type: 'string', description: 'Where / in which system this takes place.' },
                expected_result: { type: 'string', description: 'What a completed outcome looks like and how it can be checked.' },
                stop_conditions: { type: 'array', items: { type: 'string' }, description: 'Conditions under which the executor must stop and report back.' },
                confirmation_requirements: { type: 'array', items: { type: 'string' }, description: 'Pre-execution confirmations for high-risk items; rendered as a checklist in the manifest.' },
                risk_notes: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            category: { type: 'string' },
                            detail: { type: 'string', description: 'Plain-language detail; expand any risk references before submitting.' },
                            source: { type: 'string', enum: ['deliberation', 'host', 'unassessed'] },
                        },
                        required: ['category', 'detail', 'source'],
                        additionalProperties: false,
                    },
                    description: 'Required; an empty array declares the host noted no risk (never rendered as low risk).',
                },
                due_at: { type: 'string', description: 'ISO 8601 with timezone; drives the derived overdue flag only.' },
                supersedes: { type: 'string', description: 'assignment_id of a previous assignment of the same action this one replaces.' },
            },
            required: ['handoff_id', 'assignment_id', 'action_key', 'created_by', 'at', 'instructions', 'risk_notes'],
            additionalProperties: false,
        },
    },
    {
        name: 'close_human_assignment',
        description: 'Close a human assignment (HIL): a host management decision (completed | withdrawn | superseded | ' +
            'abandoned) recorded as its own event. Closing asserts nothing about execution — outcomes live in ' +
            'receipts. Returns the assignment\'s updated status view.',
        inputSchema: {
            type: 'object',
            properties: {
                handoff_id: { type: 'string' },
                assignment_id: { type: 'string' },
                closure_id: { type: 'string', description: 'Unique within this handoff; identical retries are idempotent.' },
                by: { type: 'string', description: 'Self-asserted host identity.' },
                at: { type: 'string' },
                reason: { type: 'string', enum: ['completed', 'withdrawn', 'superseded', 'abandoned'] },
                note: { type: 'string' },
            },
            required: ['handoff_id', 'assignment_id', 'closure_id', 'by', 'at', 'reason'],
            additionalProperties: false,
        },
    },
    {
        name: 'handoff_status',
        description: 'Return the full handoff record (snapshot, actions, dispositions, receipts with seq) plus a per-action ' +
            'reconciliation rollup and the human-assignment projection. Rollup states describe what the host has ' +
            'reported — an action with no report is unreported, which does not mean unexecuted.',
        inputSchema: {
            type: 'object',
            properties: {
                handoff_id: { type: 'string' },
                include_manifests: { type: 'boolean', description: 'Attach each assignment\'s stored manifest text (verbatim, never re-rendered). Default false.' },
            },
            required: ['handoff_id'],
            additionalProperties: false,
        },
    },
];
export function buildHandoffTools(store, getJob, opts = {}) {
    const byName = new Map(HANDOFF_TOOL_DEFINITIONS.map((d) => [d.name, d]));
    const annotate = (result) => {
        const ann = opts.persistenceAnnotation?.();
        if (ann && typeof result === 'object' && result !== null && !Array.isArray(result)) {
            return { ...result, persistence: ann };
        }
        return result;
    };
    const tool = (name, handler) => ({
        definition: byName.get(name),
        handler: async (args) => annotate(handler(args)),
    });
    return [
        tool('create_handoff', (args) => {
            const { job_id } = validateCreateHandoffArgs(args);
            return store.createHandoff(getJob, job_id);
        }),
        tool('add_host_action', (args) => store.addHostAction(validateAddHostActionArgs(args))),
        tool('report_disposition', (args) => store.reportDisposition(validateDispositionArgs(args))),
        tool('report_receipt', (args) => store.reportReceipt(validateReceiptArgs(args))),
        tool('create_human_assignment', (args) => store.createHumanAssignment(validateAssignmentArgs(args), ({ input, action, manifestDigest }) => renderManifest(input, action, manifestDigest))),
        tool('close_human_assignment', (args) => {
            const input = validateClosureArgs(args);
            store.closeHumanAssignment(input);
            const entry = store
                .status(input.handoff_id)
                .assignments.find((e) => e.record.assignment_id === input.assignment_id);
            if (!entry)
                throw new Error('close_human_assignment: assignment missing from status after close');
            return entry;
        }),
        tool('handoff_status', (args) => {
            const { handoff_id, include_manifests } = validateStatusArgs(args);
            return store.status(handoff_id, { includeManifests: include_manifests });
        }),
    ];
}
