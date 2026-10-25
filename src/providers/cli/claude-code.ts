/**
 * Claude Code CLI provider — requires a paid Claude plan (Pro+).
 *
 * Two modes:
 * - direct (default): the historical argv (empty toolset + MCP deny).
 *   Still not admissible for deliberation without verified evidence.
 * - restricted-read (when constructed with `restrictedRead` AND the call
 *   passes `restrictedRead.docs`): the call runs sandboxed via the
 *   unshare wrapper (spec §5) with `--tools 'Read'` + a settings overlay
 *   blocking reads outside the working directory (which is /tmp/docs,
 *   the published docs dir), auth via the host-side proxy URL only, and
 *   per-call docs published + verified before spawn and removed after.
 *   Config-file wiring of `restrictedRead` is follow-up; probes and
 *   tests pass it programmatically.
 * https://code.claude.com/docs/en/cli-reference
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliProviderBase, type CliProviderOptions } from './base.js';
import { publishCallDocs } from '../../admission/publisher.js';
import { resolveBinaryPath, runRestrictedRead } from '../../admission/wrapper.js';
import type { ChatMessage, ProviderCallOptions } from '../types.js';
import { currentSignal } from '../../utils/cancellation.js';

export interface ClaudeCodeRestrictedReadConfig {
  /** Host-side proxy URL (no credentials in the sandbox). */
  proxyUrl: string;
  proxyEnvVar?: string;
  /** Real host $HOME (covered). Defaults to process.env.HOME; missing fails closed. */
  homeDir?: string;
  /** Additional host trees to cover (repo, state dir). */
  coverDirs?: string[];
}

export class ClaudeCodeProvider extends CliProviderBase {
  readonly transport = 'claude-code';
  private readonly restrictedReadConfig?: ClaudeCodeRestrictedReadConfig;

  constructor(opts: CliProviderOptions & { restrictedRead?: ClaudeCodeRestrictedReadConfig }) {
    super(opts);
    this.restrictedReadConfig = opts.restrictedRead;
  }

  protected buildArgs(): string[] {
    const args = ['--print', '--bare', '--tools', '', '--disallowedTools', 'mcp__*',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', '', '--no-session-persistence'];
    if (this.model) args.push('--model', this.model);
    return args;
  }

  /** Restricted-read argv: only Read visible, plus a settings overlay blocking reads outside the working directory. */
  protected buildRestrictedArgs(): string[] {
    const settings = JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true } });
    const args = ['--print', '--bare', '--tools', 'Read', '--disallowedTools', 'mcp__*',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', '', '--no-session-persistence',
      '--settings', settings];
    if (this.model) args.push('--model', this.model);
    return args;
  }

  protected parseOutput(output: string): string {
    const text = output.trim();
    if (!text) throw new Error('Claude Code produced no output');
    return text;
  }

  override async chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string> {
    if (options?.restrictedRead && this.restrictedReadConfig) {
      return this.chatRestrictedRead(messages, systemPrompt, options);
    }
    return super.chat(messages, systemPrompt, options);
  }

  private async chatRestrictedRead(messages: ChatMessage[], systemPrompt: string | undefined, options: ProviderCallOptions): Promise<string> {
    const config = this.restrictedReadConfig!;
    const homeDir = config.homeDir ?? process.env.HOME;
    if (!homeDir) throw new Error('restricted-read requires a home directory to cover (fail-closed)');
    const binaryPath = resolveBinaryPath(this.binary);
    if (!binaryPath) throw new Error(`restricted-read: cannot resolve binary ${this.binary}`);
    const docsDir = mkdtempSync(join(tmpdir(), 'witan-docs-'));
    const tempDir = mkdtempSync(join(tmpdir(), 'witan-call-'));
    try {
      publishCallDocs(docsDir, options.restrictedRead!.docs);
      const result = await runRestrictedRead({
        binary: binaryPath,
        args: this.buildRestrictedArgs(),
        layout: { docsDir, tempDir, homeDir, coverDirs: config.coverDirs ?? [], binaryDir: dirname(binaryPath) },
        proxyUrl: config.proxyUrl,
        proxyEnvVar: config.proxyEnvVar,
        prompt: this.buildPrompt(messages, systemPrompt),
        signal: currentSignal(options.signal),
      });
      if (result.code !== 0) throw new Error(`${this.binary} exited ${result.code}: ${result.error.slice(0, 500)}`);
      return this.parseOutput(result.output);
    } finally {
      rmSync(docsDir, { recursive: true, force: true });
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}
