/**
 * Claude Code CLI provider — requires a paid Claude plan (Pro+).
 *
 * Two modes:
 * - direct (default): the historical argv (empty toolset + MCP deny).
 *   Still not admissible for deliberation without verified evidence.
 * - restricted-read (when constructed with `restrictedRead`): every call
 *   runs sandboxed via the unshare wrapper (spec §5) with `--tools 'Read'`
 *   + a settings overlay blocking reads outside the working directory
 *   (which is /tmp/docs, the published docs dir), auth via the host-side
 *   proxy URL only, and per-call docs published + verified before spawn
 *   and removed after. With no caller-supplied docs the docs dir is empty
 *   (the stdin prompt alone is host-provided, so the readable surface
 *   stays within host-provided content).
 *   Config-file wiring: `restricted_read` on ParticipantConfig
 *   (see config/types.ts, loader.ts, providers/factory.ts); tests may
 *   also pass it programmatically.
 * https://code.claude.com/docs/en/cli-reference
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliProviderBase, type CliProviderOptions } from './base.js';
import { publishCallDocs } from '../../admission/publisher.js';
import { resolveBinaryPath, RestrictedReadSetupError, runRestrictedRead } from '../../admission/wrapper.js';
import { hashCanonicalConfig } from '../../admission/evidence.js';
import { issueCallSnapshot, type CallSnapshot, type DocumentManifest } from '../../admission/manifest.js';
import { SecurityFailure } from '../../admission/security.js';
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
  /**
   * Host trees re-bound read-only after covering: CLI install subtrees
   * that live under a covered tree (e.g. ~/.npm-global when the binary is
   * a shim execing into it). Must not contain any covered tree.
   */
  keepDirs?: string[];
}

export class ClaudeCodeProvider extends CliProviderBase {
  readonly transport = 'claude-code';
  private readonly restrictedReadConfig?: ClaudeCodeRestrictedReadConfig;
  private callCounter = 0;
  /**
   * Last issued call snapshot (set at publish time, BEFORE spawn, so the
   * engine can capture it for in-flight calls too). The engine attaches
   * it to the call's pending record; on resume, the supplier's docs must
   * verify against this frozen manifest (spec §6), else resume refuses.
   */
  lastCallSnapshot?: { snapshot: CallSnapshot; manifest: DocumentManifest };

  constructor(opts: CliProviderOptions & { restrictedRead?: ClaudeCodeRestrictedReadConfig }) {
    super(opts);
    this.restrictedReadConfig = opts.restrictedRead;
  }

  /** Whether this provider runs every call sandboxed (restricted-read configured). */
  get restrictedRead(): boolean {
    return this.restrictedReadConfig !== undefined;
  }

  /**
   * Evidence binding for admission: the exact implementation + config this
   * instance will launch with. Undefined when not restricted-read
   * configured (direct mode can never be admitted), or when the binary
   * cannot be resolved (fail-closed: no binding, no admission).
   */
  restrictedReadBinding(): { implementation: string; configHash: string } | undefined {
    const config = this.restrictedReadConfig;
    if (!config) return undefined;
    const binary = resolveBinaryPath(this.binary);
    if (!binary) return undefined;
    return {
      implementation: `claude-code:${binary}`,
      configHash: hashCanonicalConfig({
        binary,
        args: this.buildRestrictedArgs(),
        proxyUrl: config.proxyUrl,
        proxyEnvVar: config.proxyEnvVar ?? 'ANTHROPIC_BASE_URL',
        homeDir: config.homeDir ?? process.env.HOME ?? null,
        coverDirs: config.coverDirs ?? [],
        keepDirs: config.keepDirs ?? [],
      }),
    };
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
    // Configured restricted-read means sandboxed calls, always: with docs
    // from the caller when supplied, otherwise with an empty docs dir (the
    // stdin prompt alone is host-provided, so the readable surface stays
    // within host-provided content). Unconfigured providers keep direct mode.
    if (this.restrictedReadConfig) {
      return this.chatRestrictedRead(messages, systemPrompt, options?.restrictedRead?.docs ?? [], options);
    }
    return super.chat(messages, systemPrompt, options);
  }

  private async chatRestrictedRead(messages: ChatMessage[], systemPrompt: string | undefined, docs: { name: string; content: string }[], options: ProviderCallOptions | undefined): Promise<string> {
    const config = this.restrictedReadConfig!;
    const homeDir = config.homeDir ?? process.env.HOME;
    if (!homeDir) throw new Error('restricted-read requires a home directory to cover (fail-closed)');
    const binaryPath = resolveBinaryPath(this.binary);
    if (!binaryPath) throw new Error(`restricted-read: cannot resolve binary ${this.binary}`);
    const docsDir = mkdtempSync(join(tmpdir(), 'witan-docs-'));
    const tempDir = mkdtempSync(join(tmpdir(), 'witan-call-'));
    try {
      let manifest;
      let snapshot;
      try {
        ({ manifest } = publishCallDocs(docsDir, docs));
        // Bind the call to participant × phase × manifest BEFORE spawn, so
        // the snapshot exists for the whole call (including in-flight).
        snapshot = issueCallSnapshot(manifest, this.name, options?.restrictedRead?.phase || 'unknown', Date.now(), this.callCounter++);
        this.lastCallSnapshot = { snapshot, manifest };
        options?.onCallSnapshot?.({ snapshot, manifest });
      } catch (err) {
        // Publish/snapshot failures mean the call's inputs could not be
        // bound: isolation of the call's readable surface was never
        // established — security failure, never an ordinary call failure.
        // Abort is not a security failure.
        if (err instanceof SecurityFailure) throw err;
        if ((err as Error).name === 'AbortError' || currentSignal(options?.signal)?.aborted) throw err;
        throw new SecurityFailure(`restricted-read call setup failed: ${(err as Error).message}`);
      }
      let result;
      try {
        result = await runRestrictedRead({
          binary: binaryPath,
          args: this.buildRestrictedArgs(),
          layout: { docsDir, tempDir, homeDir, coverDirs: config.coverDirs ?? [], binaryDir: dirname(binaryPath), keepDirs: config.keepDirs ?? [] },
          proxyUrl: config.proxyUrl,
          proxyEnvVar: config.proxyEnvVar,
          prompt: this.buildPrompt(messages, systemPrompt),
          signal: currentSignal(options?.signal),
          manifest,
        });
      } catch (err) {
        // Three-way classification (round-2 item 5): setup/verification
        // failures (RestrictedReadSetupError, incl. a missing setup-ok
        // marker) are security failures; timeouts, I/O errors and other
        // ordinary run failures degrade instead of killing the run.
        // The old exit-125 mapping is gone: the marker protocol, not the
        // CLI's exit code, distinguishes setup failure from a CLI that
        // itself exits 125.
        if (err instanceof SecurityFailure) throw err;
        if ((err as Error).name === 'AbortError' || currentSignal(options?.signal)?.aborted) throw err;
        if (err instanceof RestrictedReadSetupError) throw new SecurityFailure(`restricted-read setup failed: ${(err as Error).message}`);
        throw err;
      }
      // Any non-zero exit — including a CLI that itself exits 125 — is an
      // ordinary provider failure now that setup is signaled by marker.
      if (result.code !== 0) throw new Error(`${this.binary} exited ${result.code}: ${result.error.slice(0, 500)}`);
      return this.parseOutput(result.output);
    } finally {
      rmSync(docsDir, { recursive: true, force: true });
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}
