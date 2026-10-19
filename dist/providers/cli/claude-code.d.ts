/**
 * Claude Code CLI provider — requires a paid Claude plan (Pro+).
 *
 * Official tool/context controls, with conservative toolPolicy: managed policy
 * and vendor version differences prevent proving full isolation here, so the
 * deliberation preflight rejects this transport before launching it.
 * https://code.claude.com/docs/en/cli-reference
 */
import { CliProviderBase } from './base.js';
export declare class ClaudeCodeProvider extends CliProviderBase {
    readonly transport = "claude-code";
    protected buildArgs(): string[];
    protected parseOutput(output: string): string;
}
