/**
 * Async deliberation jobs for the MCP `deliberate` tool.
 *
 * Rationale: a 2-round debate takes minutes; MCP hosts time out long
 * synchronous tool calls. `deliberate` starts a job and returns a job_id
 * immediately; `deliberation_status` polls for the fixed-shape result.
 *
 * max_duration_ms is a server-side budget (not the host transport timeout).
 * If the budget expires first, the job is marked 'timeout' but the
 * background run continues — a later poll picks up the real result when it
 * lands. We never fake a result to meet the budget.
 */
import { randomUUID } from 'node:crypto';
import type { WitanConfig } from '../config/types.js';
import { deliberate, type DeliberationResult } from '../deliberation/protocol.js';
import { QuotaScheduler } from '../deliberation/scheduler.js';

export type JobStatus = 'running' | 'timeout' | 'completed' | 'partial' | 'blocked' | 'failed';

export interface Job {
  id: string;
  status: JobStatus;
  startedAt: string;
  finishedAt?: string;
  progress: string[];
  result?: DeliberationResult;
  error?: string;
}

export interface DeliberateArgs {
  question: string;
  context?: string;
  constraints?: string[];
  candidates?: { label: string; description?: string }[];
  effort?: 'quick' | 'standard' | 'deep';
  max_duration_ms?: number;
}

const EFFORT_ROUNDS: Record<string, number> = { quick: 1, standard: 2, deep: 3 };
const DEFAULT_BUDGET_MS = 15 * 60 * 1000;
const MAX_JOBS = 100;

export class JobManager {
  private jobs = new Map<string, Job>();

  constructor(private readonly getConfig: () => WitanConfig) {}

  start(args: DeliberateArgs): Job {
    if (!args.question || typeof args.question !== 'string' || !args.question.trim()) {
      throw new Error('deliberate: "question" is required');
    }
    const effort = args.effort ?? 'standard';
    if (!EFFORT_ROUNDS[effort]) throw new Error(`deliberate: effort must be quick|standard|deep, got "${effort}"`);

    const job: Job = {
      id: `witan-${randomUUID().slice(0, 8)}`,
      status: 'running',
      startedAt: new Date().toISOString(),
      progress: ['job created'],
    };
    this.jobs.set(job.id, job);
    // Bound memory: drop oldest finished jobs.
    if (this.jobs.size > MAX_JOBS) {
      const oldest = [...this.jobs.values()].find((j) => j.status !== 'running');
      if (oldest) this.jobs.delete(oldest.id);
    }

    const budgetMs = args.max_duration_ms && args.max_duration_ms > 0
      ? args.max_duration_ms
      : DEFAULT_BUDGET_MS;
    const budgetTimer = setTimeout(() => {
      if (job.status === 'running') {
        job.status = 'timeout';
        job.progress.push(`server-side budget exceeded (${budgetMs}ms); background run continues`);
      }
    }, budgetMs);
    // Don't let the timer keep the process alive by itself.
    (budgetTimer as unknown as { unref?: () => void }).unref?.();

    void this.run(job, args, budgetTimer);
    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  private async run(job: Job, args: DeliberateArgs, budgetTimer: NodeJS.Timeout): Promise<void> {
    const push = (e: string) => job.progress.push(e);
    try {
      const config = this.getConfig();
      const { validateConfig } = await import('../config/loader.js');
      validateConfig(config);
      config.deliberation = {
        ...config.deliberation,
        max_rounds: EFFORT_ROUNDS[args.effort ?? 'standard'],
      };

      const topic = buildTopic(args);
      const result = await deliberate(topic, config, {
        onEvent: push,
        scheduler: new QuotaScheduler(),
      });
      clearTimeout(budgetTimer);
      job.result = result;
      job.finishedAt = new Date().toISOString();
      // A timed-out job still gets its real result when it lands.
      job.status = result.status === 'completed' ? 'completed'
        : result.status === 'blocked' ? 'blocked' : 'partial';
      push(`finished: ${job.status}`);
    } catch (err) {
      clearTimeout(budgetTimer);
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      job.error = (err as Error).message?.slice(0, 500) ?? 'unknown error';
      push(`failed: ${job.error}`);
    }
  }
}

function buildTopic(args: DeliberateArgs): string {
  const parts = [args.question.trim()];
  if (args.context?.trim()) parts.push(`\nBackground context:\n${args.context.trim()}`);
  if (args.constraints?.length) {
    parts.push(`\nHard constraints (the decision MUST respect these):\n${args.constraints.map((c) => `- ${c}`).join('\n')}`);
  }
  if (args.candidates?.length) {
    parts.push(
      `\nCandidate options under consideration:\n${args.candidates.map((c) => `- ${c.label}${c.description ? `: ${c.description}` : ''}`).join('\n')}`
    );
  }
  return parts.join('\n');
}

/** Fixed return shape — hosts parse this, not our internals. */
export function jobToResult(job: Job): Record<string, unknown> {
  const base = {
    job_id: job.id,
    status: job.status,
    progress: job.progress,
    started_at: job.startedAt,
    finished_at: job.finishedAt ?? null,
  };
  if (job.error) return { ...base, error: job.error };
  const r = job.result;
  if (!r) return base;
  return {
    ...base,
    topic: r.topic,
    conclusion: r.decision.conclusion || null,
    confidence: r.decision.confidence,
    dissent: r.decision.dissent,
    action_items: r.actionItems,
    participants: r.participants,
    stages: r.stages,
    calls_made: r.callsMade,
    parse_errors: r.parseErrors,
    verification_status: r.verification.status,
  };
}

export const DELIBERATE_TOOL = {
  name: 'deliberate',
  description:
    'Start a multi-model deliberation on a question. Multiple configured AI models debate ' +
    '(blind first round, then cross-examination), a designated decider rules, and you get back ' +
    'a structured conclusion with approved action items. Returns a job_id immediately — poll ' +
    'deliberation_status for the result. Prefer this over asking a single model when the ' +
    'question benefits from independent scrutiny (design decisions, trade-offs, picking ' +
    'between candidate options).',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question or decision to deliberate. Required.' },
      context: { type: 'string', description: 'Background context the deliberators should know.' },
      constraints: {
        type: 'array',
        items: { type: 'string' },
        description: 'Hard constraints the decision must respect.',
      },
      candidates: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['label'],
        },
        description: 'Candidate options to choose between (for decision-type questions).',
      },
      effort: {
        type: 'string',
        enum: ['quick', 'standard', 'deep'],
        description: 'quick = 1 debate round, standard = 2, deep = 3. Default: standard.',
      },
      max_duration_ms: {
        type: 'number',
        description: 'Server-side time budget for the deliberation (default 15 min). ' +
          'This is NOT the MCP transport timeout — if the budget expires, the job is marked ' +
          'timeout but keeps running; poll again for the real result.',
      },
    },
    required: ['question'],
  },
};

export const DELIBERATION_STATUS_TOOL = {
  name: 'deliberation_status',
  description: 'Poll a deliberation job started by deliberate. Returns the fixed-shape result ' +
    'when finished (status completed/partial/blocked), or the current progress while running.',
  inputSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'The job_id returned by deliberate. Required.' },
    },
    required: ['job_id'],
  },
};
