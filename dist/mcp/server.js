/**
 * Minimal MCP server over stdio (JSON-RPC 2.0, newline-delimited).
 *
 * Speaks just enough MCP for a tools-only server:
 *   initialize → notifications/initialized → tools/list → tools/call → ping
 *
 * Hand-rolled (zero-dependency) because the environment's npm is broken;
 * the surface used here is small and stable. Swap in
 * @modelcontextprotocol/sdk when dependency installation works.
 */
const PROTOCOL_VERSION = '2024-11-05';
export function runMcpServer(opts) {
    const log = opts.onLog ?? (() => { });
    const tools = new Map(opts.tools.map((t) => [t.definition.name, t]));
    const send = (msg) => {
        process.stdout.write(JSON.stringify(msg) + '\n');
    };
    const reply = (id, result) => send({ jsonrpc: '2.0', id: id ?? null, result });
    const replyError = (id, code, message) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
    let buffer = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line)
                continue;
            let req;
            try {
                req = JSON.parse(line);
            }
            catch {
                continue; // malformed line; ignore
            }
            void handleRequest(req).catch((err) => {
                log(`handler error: ${err.message}`);
                if (req.id !== undefined && req.id !== null) {
                    replyError(req.id, -32603, `Internal error: ${err.message}`);
                }
            });
        }
    });
    async function handleRequest(req) {
        const isNotification = req.id === undefined || req.id === null;
        switch (req.method) {
            case 'initialize': {
                reply(req.id, {
                    protocolVersion: PROTOCOL_VERSION,
                    capabilities: { tools: {} },
                    serverInfo: { name: opts.name, version: opts.version },
                });
                return;
            }
            case 'notifications/initialized':
            case 'notifications/cancelled':
                return; // notifications get no response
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
                const args = params.arguments ?? {};
                const tool = tools.get(name);
                if (!tool) {
                    replyError(req.id, -32602, `Unknown tool: ${name}`);
                    return;
                }
                try {
                    const output = await tool.handler(args);
                    reply(req.id, {
                        content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
                    });
                }
                catch (err) {
                    // Tool-level failure: report as MCP error AND as content, so the
                    // host always sees something usable.
                    reply(req.id, {
                        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
                        isError: true,
                    });
                }
                return;
            }
            default:
                if (!isNotification)
                    replyError(req.id, -32601, `Method not found: ${req.method}`);
        }
    }
    // Keep the process alive on stdio; exit cleanly on EOF.
    process.stdin.on('end', () => process.exit(0));
    process.stdin.resume();
}
