/**
 * Minimal MCP server over stdio (JSON-RPC 2.0, newline-delimited).
 *
 * Speaks just enough MCP for a tools-only server:
 *   initialize → notifications/initialized → tools/list → tools/call → ping
 *
 * Originally introduced while dependency installation was blocked.
 * This small tools-only surface remains hand-rolled; SDK migration is
 * a separate change from installation and release metadata maintenance.
 *
 * Shutdown (R03): stdin EOF, SIGINT, SIGTERM → stop accepting new calls,
 * terminate tracked CLI child processes, exit after a grace period.
 * Message validation (R04): malformed/foreign payloads get JSON-RPC errors,
 * never crash the process. Notifications (R07) never get responses.
 */
import { killAllCliChildren } from '../providers/cli/base.js';
const PROTOCOL_VERSION = '2024-11-05';
const SHUTDOWN_GRACE_MS = 8000;
/**
 * P2-4: build the tools/call error payload. The persistence mode is
 * read at the unified response layer so EVERY tool error (validation,
 * unknown job, failed-state refusal) carries it; a stale per-error
 * attachment is only a fallback.
 */
export function toolErrorPayload(err, persistenceAnnotation) {
    const ann = persistenceAnnotation?.() ?? err.persistence;
    return {
        error: err.message,
        ...(typeof ann === 'string' ? { persistence: ann } : {}),
    };
}
/**
 * Round-3 P2: the tools/call dispatch as a pure, testable unit — the
 * single place where a tool handler's throw becomes an MCP error
 * response. Exported so tests can verify the COMPLETE response object
 * (isError + annotated payload), not just the payload builder.
 */
export async function dispatchToolCall(opts, tool, args) {
    try {
        const output = await tool.handler(args);
        return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
    }
    catch (err) {
        return {
            content: [{ type: 'text', text: JSON.stringify(toolErrorPayload(err, opts.persistenceAnnotation)) }],
            isError: true,
        };
    }
}
// Bound each unfinished stdio frame to 16 MiB, including UTF-8 bytes.
export const MAX_INPUT_FRAME_BYTES = 16 * 1024 * 1024;
/** Incremental newline framing; discard an oversized frame through its delimiter. */
export class InputFrameParser {
    onFrame;
    onError;
    buffer = '';
    bytes = 0;
    discarding = false;
    get bufferedBytes() { return this.bytes; }
    constructor(onFrame, onError) {
        this.onFrame = onFrame;
        this.onError = onError;
    }
    push(chunk) {
        let start = 0;
        while (start < chunk.length) {
            const newline = chunk.indexOf('\n', start);
            const end = newline < 0 ? chunk.length : newline;
            const part = chunk.slice(start, end);
            if (!this.discarding) {
                const size = Buffer.byteLength(part, 'utf8');
                if (this.bytes + size > MAX_INPUT_FRAME_BYTES) {
                    this.buffer = '';
                    this.bytes = 0;
                    this.discarding = true;
                    this.onError({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Input frame exceeds ${MAX_INPUT_FRAME_BYTES} bytes` } });
                }
                else {
                    this.buffer += part;
                    this.bytes += size;
                }
            }
            if (newline < 0)
                break;
            if (!this.discarding)
                this.onFrame(this.buffer.trim());
            this.buffer = '';
            this.bytes = 0;
            this.discarding = false;
            start = newline + 1;
        }
    }
}
/** Validate a parsed JSON value as a JSON-RPC request/notification (R04). Exported for testing. */
export function asRequest(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, error: 'request must be a JSON object' };
    }
    const o = value;
    if (o.jsonrpc !== '2.0')
        return { ok: false, error: 'jsonrpc must be "2.0"' };
    if (typeof o.method !== 'string' || !o.method)
        return { ok: false, error: 'method must be a non-empty string' };
    if (Object.prototype.hasOwnProperty.call(o, 'id') &&
        typeof o.id !== 'string' && !(typeof o.id === 'number' && Number.isSafeInteger(o.id))) {
        return { ok: false, error: 'id must be a string, finite integer, or omitted (notification)' };
    }
    if (o.params !== undefined && (typeof o.params !== 'object' || o.params === null || Array.isArray(o.params))) {
        return { ok: false, error: 'params must be an object when present' };
    }
    return { ok: true, req: value };
}
export async function runMcpServer(opts) {
    const log = opts.onLog ?? (() => { });
    const tools = new Map(opts.tools.map((t) => [t.definition.name, t]));
    let shuttingDown = false;
    let finish;
    const stopped = new Promise((resolve) => { finish = resolve; });
    const send = (msg) => {
        try {
            process.stdout.write(JSON.stringify(msg) + '\n');
        }
        catch { /* stdout gone; nothing to do */ }
    };
    const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
    const replyError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
    async function shutdown(reason) {
        if (shuttingDown)
            return;
        shuttingDown = true;
        log(`shutdown (${reason}): stopping new calls, reaping child processes`);
        let deadline;
        try {
            await Promise.race([
                Promise.resolve(opts.onShutdown?.()),
                new Promise((_resolve, reject) => {
                    deadline = setTimeout(() => reject(new Error('shutdown deadline exceeded')), SHUTDOWN_GRACE_MS);
                }),
            ]);
        }
        catch (err) {
            log(`shutdown error: ${err.message}`);
            process.exitCode = 1;
        }
        finally {
            if (deadline)
                clearTimeout(deadline);
            try {
                await killAllCliChildren();
            }
            catch (err) {
                log(`process cleanup failed: ${err.message}`);
                process.exitCode = 1;
            }
            process.stdin.off('data', onData);
            process.stdin.off('end', onEnd);
            process.off('SIGINT', onSigint);
            process.off('SIGTERM', onSigterm);
            process.stdin.pause();
            finish();
        }
    }
    async function handleRequest(req) {
        const isNotification = !Object.prototype.hasOwnProperty.call(req, 'id');
        // R07: notifications never get a response and never start tool work.
        if (isNotification) {
            if (req.method !== 'notifications/initialized' && req.method !== 'notifications/cancelled') {
                log(`ignoring unknown notification: ${req.method}`);
            }
            return;
        }
        if (shuttingDown) {
            replyError(req.id, -32603, 'Server is shutting down');
            return;
        }
        switch (req.method) {
            case 'initialize': {
                reply(req.id, {
                    protocolVersion: PROTOCOL_VERSION,
                    capabilities: { tools: {} },
                    serverInfo: { name: opts.name, version: opts.version },
                });
                return;
            }
            case 'ping':
                reply(req.id, {});
                return;
            case 'tools/list':
                reply(req.id, {
                    tools: [...tools.values()].map((t) => t.definition),
                });
                return;
            case 'tools/call': {
                const params = req.params ?? {};
                const name = params.name;
                if (typeof name !== 'string') {
                    replyError(req.id, -32602, 'tools/call: params.name must be a string');
                    return;
                }
                const args = params.arguments;
                if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) {
                    replyError(req.id, -32602, 'tools/call: arguments must be an object');
                    return;
                }
                const tool = tools.get(name);
                if (!tool) {
                    replyError(req.id, -32602, `Unknown tool: ${name}`);
                    return;
                }
                const response = await dispatchToolCall(opts, tool, (args ?? {}));
                reply(req.id, response);
                return;
            }
            default:
                replyError(req.id, -32601, `Method not found: ${req.method}`);
        }
    }
    const parser = new InputFrameParser((line) => {
        if (!line)
            return;
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            // -32700 Parse error, no id to reply to.
            send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
            return;
        }
        const checked = asRequest(parsed);
        if (!checked.ok) {
            // -32600 Invalid Request. No usable id → null.
            const rawId = parsed?.id;
            const id = typeof rawId === 'string' || (typeof rawId === 'number' && Number.isSafeInteger(rawId)) ? rawId : null;
            replyError(id, -32600, `Invalid request: ${checked.error}`);
            return;
        }
        const req = checked.req;
        void handleRequest(req).catch((err) => {
            log(`handler error: ${err.message}`);
            // req is validated here, so req.id access is safe (R04).
            if (req.id !== undefined && req.id !== null) {
                replyError(req.id, -32603, `Internal error: ${err.message}`);
            }
        });
    }, send);
    process.stdin.setEncoding('utf-8');
    const onData = (chunk) => {
        if (!shuttingDown)
            parser.push(chunk);
    };
    const onEnd = () => { void shutdown('stdin EOF'); };
    const onSigint = () => { void shutdown('SIGINT'); };
    const onSigterm = () => { void shutdown('SIGTERM'); };
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    process.stdin.resume();
    await stopped;
}
