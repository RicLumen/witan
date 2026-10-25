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
 *   Config-file wiring of `restrictedRead` is follow-up; probes and
 *   tests pass it programmatically.
 * https://code.claude.com/docs/en/cli-reference
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliProviderBase } from './base.js';
import { publishCallDocs } from '../../admission/publisher.js';
import { resolveBinaryPath, runRestrictedRead } from '../../admission/wrapper.js';
import { currentSignal } from '../../utils/cancellation.js';
export class ClaudeCodeProvider extends CliProviderBase {
    transport = 'claude-code';
    restrictedReadConfig;
    constructor(opts) {
        super(opts);
        this.restrictedReadConfig = opts.restrictedRead;
    }
    /** Whether this provider runs every call sandboxed (restricted-read configured). */
    get restrictedRead() {
        return this.restrictedReadConfig !== undefined;
    }
    buildArgs() {
        const args = ['--print', '--bare', '--tools', '', '--disallowedTools', 'mcp__*',
            '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
            '--setting-sources', '', '--no-session-persistence'];
        if (this.model)
            args.push('--model', this.model);
        return args;
    }
    /** Restricted-read argv: only Read visible, plus a settings overlay blocking reads outside the working directory. */
    buildRestrictedArgs() {
        const settings = JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true } });
        const args = ['--print', '--bare', '--tools', 'Read', '--disallowedTools', 'mcp__*',
            '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
            '--setting-sources', '', '--no-session-persistence',
            '--settings', settings];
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
    async chat(messages, systemPrompt, options) {
        // Configured restricted-read means sandboxed calls, always: with docs
        // from the caller when supplied, otherwise with an empty docs dir (the
        // stdin prompt alone is host-provided, so the readable surface stays
        // within host-provided content). Unconfigured providers keep direct mode.
        if (this.restrictedReadConfig) {
            return this.chatRestrictedRead(messages, systemPrompt, options?.restrictedRead?.docs ?? [], options);
        }
        return super.chat(messages, systemPrompt, options);
    }
    async chatRestrictedRead(messages, systemPrompt, docs, options) {
        const config = this.restrictedReadConfig;
        const homeDir = config.homeDir ?? process.env.HOME;
        if (!homeDir)
            throw new Error('restricted-read requires a home directory to cover (fail-closed)');
        const binaryPath = resolveBinaryPath(this.binary);
        if (!binaryPath)
            throw new Error(`restricted-read: cannot resolve binary ${this.binary}`);
        const docsDir = mkdtempSync(join(tmpdir(), 'witan-docs-'));
        const tempDir = mkdtempSync(join(tmpdir(), 'witan-call-'));
        try {
            publishCallDocs(docsDir, docs);
            const result = await runRestrictedRead({
                binary: binaryPath,
                args: this.buildRestrictedArgs(),
                layout: { docsDir, tempDir, homeDir, coverDirs: config.coverDirs ?? [], binaryDir: dirname(binaryPath), keepDirs: config.keepDirs ?? [] },
                proxyUrl: config.proxyUrl,
                proxyEnvVar: config.proxyEnvVar,
                prompt: this.buildPrompt(messages, systemPrompt),
                signal: currentSignal(options?.signal),
            });
            if (result.code !== 0)
                throw new Error(`${this.binary} exited ${result.code}: ${result.error.slice(0, 500)}`);
            return this.parseOutput(result.output);
        }
        finally {
            rmSync(docsDir, { recursive: true, force: true });
            rmSync(tempDir, { recursive: true, force: true });
        }
    }
}
