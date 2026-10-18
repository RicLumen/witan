/**
 * Claude Code CLI provider — requires a paid Claude plan (Pro+).
 *
 * No permission-bypass flags are passed. Runs in an isolated temp dir
 * (see base). Tool use during deliberation is further constrained by
 * keeping the working directory empty; the CLI's own permission model
 * applies for anything beyond that.
 */
import { CliProviderBase } from './base.js';

export class ClaudeCodeProvider extends CliProviderBase {
  readonly transport = 'claude-code';

  protected buildArgs(): string[] {
    const args = ['--print'];
    if (this.model) args.push('--model', this.model);
    return args;
  }

  protected parseOutput(output: string): string {
    const text = output.trim();
    if (!text) throw new Error('Claude Code produced no output');
    return text;
  }
}
