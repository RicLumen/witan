/** Claude Code CLI provider — requires a paid Claude plan (Pro+). Gracefully unavailable otherwise. */
import { CliProviderBase } from './base.js';
export class ClaudeCodeProvider extends CliProviderBase {
    transport = 'claude-code';
    buildArgs() {
        const args = ['--print', '--dangerously-skip-permissions'];
        if (this.model)
            args.push('--model', this.model);
        return args;
    }
    parseOutput(output) {
        const text = output.trim();
        if (!text)
            throw new Error('Claude Code produced no output');
        return text;
    }
}
