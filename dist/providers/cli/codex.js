/**
 * Codex CLI provider — reuses the user's ChatGPT subscription login.
 *
 * Tools are still possible: restricted-read deliberation admits this
 * transport only with verified evidence for this implementation + config.
 * These official flags only reduce ambient configuration/session use.
 * https://developers.openai.com/codex/cli/reference/
 */
import { CliProviderBase } from './base.js';
/**
 * Escape a native value as a TOML basic string for `-c` overrides.
 * Passthrough is not raw concatenation: quotes, backslashes and
 * control characters must survive as data, never as syntax. The argv
 * itself is an array (no shell), so this is the only escaping layer.
 */
export function tomlBasicString(value) {
    let out = '"';
    for (const ch of value) {
        const code = ch.codePointAt(0);
        if (ch === '"')
            out += '\\"';
        else if (ch === '\\')
            out += '\\\\';
        else if (ch === '\n')
            out += '\\n';
        else if (ch === '\r')
            out += '\\r';
        else if (ch === '\t')
            out += '\\t';
        else if (code < 0x20 || code === 0x7f)
            out += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
        else
            out += ch;
    }
    return `${out}"`;
}
export class CodexCliProvider extends CliProviderBase {
    transport = 'codex-cli';
    toolPolicy = 'sandboxed';
    constructor(opts) {
        super(opts);
    }
    buildArgs() {
        // Read-only sandbox in an isolated temp dir: the model can think, not act.
        // --skip-git-repo-check: the temp dir is not a repo; nothing to check.
        const args = ['exec', '--json', '-s', 'read-only', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules', '-'];
        if (this.model)
            args.push('--model', this.model);
        // Native reasoning-effort passthrough (runtime spec §3). Generation
        // path only: checkAvailability runs --version and never sees this.
        if (this.effectiveReasoningEffort !== undefined) {
            args.push('-c', `model_reasoning_effort=${tomlBasicString(this.effectiveReasoningEffort)}`);
        }
        return args;
    }
    parseOutput(output) {
        let text = '';
        for (const line of output.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            try {
                const event = JSON.parse(trimmed);
                if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item?.text) {
                    text += event.item.text;
                }
            }
            catch { /* not JSON, ignore */ }
        }
        if (!text.trim())
            throw new Error('Codex produced no agent message');
        return text;
    }
}
