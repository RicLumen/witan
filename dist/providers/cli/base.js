/**
 * Shared base for subscription-based CLI providers (codex, claude-code, ...).
 *
 * Deliberation boundary (R01): these providers are used for *thinking*, never
 * for acting. Two structural guards, not just prompts:
 *  1. Each deliberation runs in an isolated empty working directory, so even
 *     if the model reaches for tools there is nothing valuable to touch.
 *  2. No permission-bypass flags are ever passed. Codex uses read-only sandbox.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withRetry } from '../../utils/retry.js';
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * Registry of live CLI child processes, for graceful shutdown (R03).
 * The MCP server kills these on EOF/SIGINT/SIGTERM instead of orphaning them.
 */
const liveChildren = new Set();
export function killAllCliChildren() {
    for (const child of liveChildren) {
        try {
            child.kill('SIGTERM');
        }
        catch { /* ignore */ }
    }
    // Escalate shortly after for the stubborn ones.
    setTimeout(() => {
        for (const child of liveChildren) {
            try {
                child.kill('SIGKILL');
            }
            catch { /* ignore */ }
        }
    }, 3000).unref?.();
}
export function liveCliChildCount() {
    return liveChildren.size;
}
export class CliProviderBase {
    name;
    model;
    /**
     * CLI transports run the vendor CLI as a subprocess: the model keeps its
     * native tool capability inside the CLI's sandbox. Read-only sandbox +
     * isolated cwd mitigate, but do NOT verifiably disable tools —
     * v2 zero-tool admission (§2 P5) therefore rejects CLI transports.
     */
    toolPolicy = 'sandboxed';
    binary;
    cwd;
    timeoutMs;
    constructor(opts) {
        this.name = opts.name;
        this.binary = opts.binEnvVar && process.env[opts.binEnvVar]
            ? process.env[opts.binEnvVar]
            : opts.binary;
        this.model = opts.model ?? '';
        // Deliberation isolation: never inherit the user's project directory
        // unless the caller explicitly opts in (executor role only).
        this.cwd = opts.cwd ?? mkdtempSync(join(tmpdir(), 'witan-delib-'));
        this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    }
    async chat(messages, systemPrompt) {
        const prompt = this.buildPrompt(messages, systemPrompt);
        return withRetry(() => this.runCli(prompt));
    }
    buildPrompt(messages, systemPrompt) {
        const parts = [];
        if (systemPrompt)
            parts.push(`System instructions:\n${systemPrompt}`);
        for (const m of messages) {
            parts.push(`${m.role === 'assistant' ? 'Assistant' : 'User'}:\n${m.content}`);
        }
        return parts.join('\n\n');
    }
    runCli(prompt) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const settle = (fn) => { if (!settled) {
                settled = true;
                fn();
            } };
            const child = spawn(this.binary, this.buildArgs(), {
                cwd: this.cwd,
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            liveChildren.add(child);
            const untrack = () => { liveChildren.delete(child); };
            let output = '';
            let error = '';
            // Deadline with escalation: SIGTERM, then SIGKILL (R10).
            const killTimer = this.timeoutMs > 0
                ? setTimeout(() => {
                    child.kill('SIGTERM');
                    setTimeout(() => {
                        if (!settled) {
                            try {
                                child.kill('SIGKILL');
                            }
                            catch { /* already gone */ }
                            settle(() => reject(new Error(`${this.binary} timed out after ${this.timeoutMs}ms and did not exit`)));
                        }
                    }, 5000).unref?.();
                }, this.timeoutMs)
                : undefined;
            killTimer?.unref?.();
            const cleanup = () => { if (killTimer)
                clearTimeout(killTimer); };
            child.stdout.on('data', (d) => { output += d.toString(); });
            child.stderr.on('data', (d) => { error += d.toString(); });
            child.on('error', (err) => {
                cleanup();
                untrack();
                settle(() => reject(new Error(`${this.binary} not available: ${err.message}`)));
            });
            // stdin errors (EPIPE when the CLI exits early) must not crash the process (R11).
            child.stdin.on('error', (err) => {
                cleanup();
                untrack();
                try {
                    child.kill('SIGKILL');
                }
                catch { /* ignore */ }
                settle(() => reject(new Error(`${this.binary} stdin error: ${err.message}`)));
            });
            child.on('close', (code) => {
                cleanup();
                untrack();
                settle(() => {
                    if (code !== 0) {
                        reject(new Error(`${this.binary} exited ${code}: ${error.slice(0, 500)}`));
                        return;
                    }
                    try {
                        resolve(this.parseOutput(output));
                    }
                    catch (err) {
                        reject(err);
                    }
                });
            });
            try {
                child.stdin.write(prompt);
                child.stdin.end();
            }
            catch (err) {
                cleanup();
                untrack();
                try {
                    child.kill('SIGKILL');
                }
                catch { /* ignore */ }
                settle(() => reject(new Error(`${this.binary} failed to write prompt: ${err.message}`)));
            }
        });
    }
    async checkAvailability() {
        return new Promise((resolve) => {
            let settled = false;
            const child = spawn(this.binary, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    try {
                        child.kill('SIGKILL');
                    }
                    catch { /* ignore */ }
                    // --version proves the binary runs, NOT that the user is logged in
                    // or has quota. Report that honestly (R17).
                    resolve({ available: false, reason: 'error', detail: 'version check timed out' });
                }
            }, 10000);
            timer.unref?.();
            child.stdout.on('data', (d) => { out += d.toString(); });
            child.on('error', () => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve({ available: false, reason: 'not_installed', detail: `${this.binary} not found` });
                }
            });
            child.on('close', (code) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    if (code === 0) {
                        resolve({
                            available: true,
                            detail: `binary ok: ${out.trim().slice(0, 80)} (login/quota not verified by --version)`,
                        });
                    }
                    else {
                        resolve({ available: false, reason: 'error', detail: `${this.binary} --version failed` });
                    }
                }
            });
        });
    }
}
