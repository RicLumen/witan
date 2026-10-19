/**
 * Codex CLI provider — reuses the user's ChatGPT subscription login.
 *
 * Tools are still possible: zero-tool deliberation explicitly rejects this
 * transport. These official flags only reduce ambient configuration/session use.
 * https://developers.openai.com/codex/cli/reference/
 */
import { CliProviderBase, type CliProviderOptions } from './base.js';
export declare class CodexCliProvider extends CliProviderBase {
    readonly transport = "codex-cli";
    readonly toolPolicy: "sandboxed";
    constructor(opts: CliProviderOptions & {
        allowWrite?: boolean;
    });
    protected buildArgs(): string[];
    protected parseOutput(output: string): string;
}
