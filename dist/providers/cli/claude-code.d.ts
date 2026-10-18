/** Claude Code CLI provider — requires a paid Claude plan (Pro+). Gracefully unavailable otherwise. */
import { CliProviderBase } from './base.js';
export declare class ClaudeCodeProvider extends CliProviderBase {
    readonly transport = "claude-code";
    protected buildArgs(): string[];
    protected parseOutput(output: string): string;
}
