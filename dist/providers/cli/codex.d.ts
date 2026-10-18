/** Codex CLI provider — reuses the user's ChatGPT subscription login. */
import { CliProviderBase } from './base.js';
export declare class CodexCliProvider extends CliProviderBase {
    readonly transport = "codex-cli";
    protected buildArgs(): string[];
    protected parseOutput(output: string): string;
}
