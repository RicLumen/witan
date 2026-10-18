/** Codex CLI provider — reuses the user's ChatGPT subscription login. */
import { CliProviderBase } from './base.js';
export class CodexCliProvider extends CliProviderBase {
    transport = 'codex-cli';
    buildArgs() {
        const args = ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox', '-'];
        if (this.model)
            args.push('--model', this.model);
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
