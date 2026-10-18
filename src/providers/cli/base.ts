/**
 * Shared base for subscription-based CLI providers (codex, claude-code, ...).
 *
 * These reuse the user's official CLI login — no API key. The binary can be
 * overridden via env (e.g. CODEX_BIN) to dodge stale bundled versions.
 */
import { spawn } from 'node:child_process';
import type { AIProvider, ChatMessage, ProviderStatus } from '../types.js';
import { withRetry } from '../../utils/retry.js';

export interface CliProviderOptions {
  name: string;
  /** Binary name, e.g. 'codex'. */
  binary: string;
  /** Env var holding a binary override, e.g. 'CODEX_BIN'. */
  binEnvVar?: string;
  model?: string;
  cwd?: string;
  timeoutMs?: number;
}

export abstract class CliProviderBase implements AIProvider {
  readonly name: string;
  abstract readonly transport: string;
  readonly model: string;
  protected readonly binary: string;
  protected readonly cwd: string;
  protected readonly timeoutMs: number;

  constructor(opts: CliProviderOptions) {
    this.name = opts.name;
    this.binary = opts.binEnvVar && process.env[opts.binEnvVar]
      ? process.env[opts.binEnvVar]!
      : opts.binary;
    this.model = opts.model ?? '';
    this.cwd = opts.cwd ?? process.cwd();
    this.timeoutMs = opts.timeoutMs ?? 0;
  }

  /** Subclass builds the CLI args for a prompt read from stdin. */
  protected abstract buildArgs(): string[];

  /** Subclass extracts the assistant text from raw CLI output. */
  protected abstract parseOutput(output: string): string;

  async chat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
    const prompt = this.buildPrompt(messages, systemPrompt);
    return withRetry(() => this.runCli(prompt));
  }

  protected buildPrompt(messages: ChatMessage[], systemPrompt?: string): string {
    const parts: string[] = [];
    if (systemPrompt) parts.push(`System instructions:\n${systemPrompt}`);
    for (const m of messages) {
      parts.push(`${m.role === 'assistant' ? 'Assistant' : 'User'}:\n${m.content}`);
    }
    return parts.join('\n\n');
  }

  protected runCli(prompt: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary, this.buildArgs(), {
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let output = '';
      let error = '';
      const timer = this.timeoutMs > 0
        ? setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`${this.binary} timed out`)); }, this.timeoutMs)
        : undefined;
      child.stdout.on('data', (d) => { output += d.toString(); });
      child.stderr.on('data', (d) => { error += d.toString(); });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`${this.binary} not available: ${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`${this.binary} exited ${code}: ${error.slice(0, 500)}`));
          return;
        }
        try {
          resolve(this.parseOutput(output));
        } catch (err) {
          reject(err);
        }
      });
      child.stdin.write(prompt);
      child.stdin.end();
    });
  }

  async checkAvailability(): Promise<ProviderStatus> {
    return new Promise((resolve) => {
      const child = spawn(this.binary, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.on('error', () => resolve({ available: false, reason: 'not_installed', detail: `${this.binary} not found` }));
      child.on('close', (code) => {
        if (code === 0) resolve({ available: true, detail: out.trim().slice(0, 80) });
        else resolve({ available: false, reason: 'error', detail: `${this.binary} --version failed` });
      });
      setTimeout(() => { child.kill(); resolve({ available: false, reason: 'error', detail: 'version check timed out' }); }, 10000);
    });
  }
}
