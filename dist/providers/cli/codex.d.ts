/**
 * Codex CLI provider — reuses the user's ChatGPT subscription login.
 *
 * Deliberation runs with read-only sandbox in an isolated temp dir.
 * The bypass-approvals flag is NEVER used here; execution capability
 * belongs to the executor role, which is a separate construction.
 */
import { CliProviderBase, type CliProviderOptions } from './base.js';
export declare class CodexCliProvider extends CliProviderBase {
    readonly transport = "codex-cli";
    constructor(opts: CliProviderOptions & {
        allowWrite?: boolean;
    });
    protected buildArgs(): string[];
    protected parseOutput(output: string): string;
}
