/**
 * Codex CLI provider — reuses the user's ChatGPT subscription login.
 *
 * Tools are still possible: zero-tool deliberation explicitly rejects this
 * transport. These official flags only reduce ambient configuration/session use.
 * https://developers.openai.com/codex/cli/reference/
 */
import { CliProviderBase, type CliProviderOptions } from './base.js';
/**
 * Escape a native value as a TOML basic string for `-c` overrides.
 * Passthrough is not raw concatenation: quotes, backslashes and
 * control characters must survive as data, never as syntax. The argv
 * itself is an array (no shell), so this is the only escaping layer.
 */
export declare function tomlBasicString(value: string): string;
export declare class CodexCliProvider extends CliProviderBase {
    readonly transport = "codex-cli";
    readonly toolPolicy: "sandboxed";
    constructor(opts: CliProviderOptions & {
        allowWrite?: boolean;
    });
    protected buildArgs(): string[];
    protected parseOutput(output: string): string;
}
