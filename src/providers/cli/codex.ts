/**
 * Codex CLI provider — reuses the user's ChatGPT subscription login.
 *
 * Tools are still possible: zero-tool deliberation explicitly rejects this
 * transport. These official flags only reduce ambient configuration/session use.
 * https://developers.openai.com/codex/cli/reference/
 */
import { CliProviderBase, type CliProviderOptions } from './base.js';

export class CodexCliProvider extends CliProviderBase {
  readonly transport = 'codex-cli';
  readonly toolPolicy = 'sandboxed' as const;

  constructor(opts: CliProviderOptions & { allowWrite?: boolean }) {
    super(opts);
  }

  protected buildArgs(): string[] {
    // Read-only sandbox in an isolated temp dir: the model can think, not act.
    // --skip-git-repo-check: the temp dir is not a repo; nothing to check.
    const args = ['exec', '--json', '-s', 'read-only', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules', '-'];
    if (this.model) args.push('--model', this.model);
    return args;
  }

  protected parseOutput(output: string): string {
    let text = '';
    for (const line of output.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = JSON.parse(trimmed);
        if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item?.text) {
          text += event.item.text;
        }
      } catch { /* not JSON, ignore */ }
    }
    if (!text.trim()) throw new Error('Codex produced no agent message');
    return text;
  }
}
