/**
 * Claude Code CLI provider — requires a paid Claude plan (Pro+).
 *
 * Official tool/context controls, with conservative toolPolicy: managed policy
 * and vendor version differences prevent proving full isolation here, so the
 * deliberation preflight rejects this transport before launching it.
 * https://code.claude.com/docs/en/cli-reference
 */
import { CliProviderBase } from './base.js';
export class ClaudeCodeProvider extends CliProviderBase {
    transport = 'claude-code';
    buildArgs() {
        const args = ['--print', '--bare', '--tools', '', '--disallowedTools', 'mcp__*',
            '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
            '--setting-sources', '', '--no-session-persistence'];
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
