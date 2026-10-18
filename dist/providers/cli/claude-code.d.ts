/**
 * Claude Code CLI provider — requires a paid Claude plan (Pro+).
 *
 * No permission-bypass flags are passed. Runs in an isolated temp dir
 * (see base). Tool use during deliberation is further constrained by
 * keeping the working directory empty; the CLI's own permission model
 * applies for anything beyond that.
 */
import { CliProviderBase } from './base.js';
export declare class ClaudeCodeProvider extends CliProviderBase {
    readonly transport = "claude-code";
    protected buildArgs(): string[];
    protected parseOutput(output: string): string;
}
