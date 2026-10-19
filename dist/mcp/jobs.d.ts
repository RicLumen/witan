import type { WitanConfig } from '../config/types.js';
import type { ConsensusResultV2 } from '../consensus/types.js';
import { type DeliberationResult } from '../deliberation/protocol.js';
export type JobStatus = 'running' | 'timeout' | 'completed' | 'partial' | 'blocked' | 'failed';
export interface Job {
    id: string;
    status: JobStatus;
    startedAt: string;
    finishedAt?: string;
    progress: string[];
    /** v1 原生结果（v1 job）。 */
    result?: DeliberationResult;
    /**
     * v2 原生结果（R-20）：带 protocol_version 判别，不经过 v1 适配。
     * v1 job 此字段为空；v2 job 的 result 为空。
     */
    resultV2?: ConsensusResultV2;
    protocol?: 'v1' | 'v2';
    error?: string;
}
export interface DeliberateArgs {
    question: string;
    context?: string;
    constraints?: string[];
    candidates?: {
        label: string;
        description?: string;
    }[];
    effort?: 'quick' | 'standard' | 'deep';
    max_duration_ms?: number;
    /** Deliberation protocol: 'v1' (default) or 'v2' (consensus protocol). */
    protocol?: 'v1' | 'v2';
}
export declare class JobManager {
    private readonly getConfig;
    private jobs;
    /** Shared across all jobs: per-participant rpm/rpd ledger (R02). */
    private readonly ledger;
    private closing;
    private shutdownTask?;
    private readonly controllers;
    private readonly tasks;
    constructor(getConfig: () => WitanConfig);
    static validateStatusArgs(raw: unknown): string;
    shutdown(timeoutMs?: number): Promise<void>;
    /** Strict argument validation BEFORE any job is created or model called (R06). */
    static validateArgs(raw: unknown): DeliberateArgs;
    start(rawArgs: unknown): Job;
    get(id: string): Job | undefined;
    /** Evict oldest finished jobs down to cap. Never touches active jobs (R01). */
    private evictFinished;
    private run;
}
/** Fixed return shape — hosts parse this, not our internals. */
export declare function jobToResult(job: Job): Record<string, unknown>;
export declare const DELIBERATE_TOOL: {
    name: string;
    description: string;
    inputSchema: {
        type: string;
        properties: {
            question: {
                type: string;
                description: string;
            };
            context: {
                type: string;
                description: string;
            };
            constraints: {
                type: string;
                items: {
                    type: string;
                };
                description: string;
            };
            candidates: {
                type: string;
                items: {
                    type: string;
                    properties: {
                        label: {
                            type: string;
                        };
                        description: {
                            type: string;
                        };
                    };
                    required: string[];
                };
                description: string;
            };
            effort: {
                type: string;
                enum: string[];
                description: string;
            };
            max_duration_ms: {
                type: string;
                description: string;
            };
            protocol: {
                type: string;
                enum: string[];
                description: string;
            };
        };
        required: string[];
    };
};
export declare const DELIBERATION_STATUS_TOOL: {
    name: string;
    description: string;
    inputSchema: {
        type: string;
        properties: {
            job_id: {
                type: string;
                description: string;
            };
        };
        required: string[];
    };
};
