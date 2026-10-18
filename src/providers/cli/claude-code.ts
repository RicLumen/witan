/** Claude Code CLI provider — requires a paid Claude plan (Pro+). Gracefully unavailable otherwise. */
import { CliProviderBase } from './base.js';

export class ClaudeCodeProvider extends CliProviderBase {
  readonly transport = 'claude-code';

  protected buildArgs(): string[] {
    const args = ['--print', '--dangerously-skip-permissions'];
    if (this.model) args.push('--model', this.model);
    return args;
  }

  protected parseOutput(output: string): string {
    const text = output.trim();
    if (!text) throw new Error('Claude Code produced no output');
    return text;
  }
}
