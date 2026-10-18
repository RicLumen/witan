/**
 * Minimal MCP server over stdio (JSON-RPC 2.0, newline-delimited).
 *
 * Speaks just enough MCP for a tools-only server:
 *   initialize → notifications/initialized → tools/list → tools/call → ping
 *
 * Hand-rolled (zero-dependency) because the environment's npm is broken;
 * the surface used here is small and stable. Swap in
 * @modelcontextprotocol/sdk when dependency installation works.
 *
 * Shutdown (R03): stdin EOF, SIGINT, SIGTERM → stop accepting new calls,
 * terminate tracked CLI child processes, exit after a grace period.
 * Message validation (R04): malformed/foreign payloads get JSON-RPC errors,
 * never crash the process. Notifications (R07) never get responses.
 */

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolHandler {
  (args: Record<string, unknown>): Promise<unknown>;
}

export interface McpServerOptions {
  name: string;
  version: string;
  tools: { definition: ToolDefinition; handler: ToolHandler }[];
  onLog?: (msg: string) => void;
  /** Called during shutdown; use to cancel/reap work the server doesn't own. */
  onShutdown?: () => void;
}

const PROTOCOL_VERSION = '2024-11-05';
const SHUTDOWN_GRACE_MS = 8000;

/** Validate a parsed JSON value as a JSON-RPC request/notification (R04). Exported for testing. */
export function asRequest(value: unknown): { ok: true; req: JsonRpcRequest } | { ok: false; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'request must be a JSON object' };
  }
  const o = value as Record<string, unknown>;
  if (o.jsonrpc !== '2.0') return { ok: false, error: 'jsonrpc must be "2.0"' };
  if (typeof o.method !== 'string' || !o.method) return { ok: false, error: 'method must be a non-empty string' };
  if (o.id !== undefined && o.id !== null && typeof o.id !== 'string' && typeof o.id !== 'number') {
    return { ok: false, error: 'id must be a string, number, or omitted (notification)' };
  }
  if (o.params !== undefined && (typeof o.params !== 'object' || o.params === null || Array.isArray(o.params))) {
    return { ok: false, error: 'params must be an object when present' };
  }
  return { ok: true, req: value as JsonRpcRequest };
}

export function runMcpServer(opts: McpServerOptions): void {
  const log = opts.onLog ?? (() => {});
  const tools = new Map(opts.tools.map((t) => [t.definition.name, t]));
  let shuttingDown = false;

  const send = (msg: unknown) => {
    try {
      process.stdout.write(JSON.stringify(msg) + '\n');
    } catch { /* stdout gone; nothing to do */ }
  };

  const reply = (id: string | number, result: unknown) =>
    send({ jsonrpc: '2.0', id, result });

  const replyError = (id: string | number | null, code: number, message: string) =>
    send({ jsonrpc: '2.0', id, error: { code, message } });

  function shutdown(reason: string): void {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutdown (${reason}): stopping new calls, reaping child processes`);
    try { opts.onShutdown?.(); } catch (err) {
      log(`onShutdown error: ${(err as Error).message}`);
    }
    // Give in-flight work a grace period, then force exit.
    setTimeout(() => {
      log('shutdown grace expired, exiting');
      process.exit(0);
    }, SHUTDOWN_GRACE_MS).unref?.();
  }

  async function handleRequest(req: JsonRpcRequest): Promise<void> {
    const isNotification = req.id === undefined || req.id === null;

    // R07: notifications never get a response and never start tool work.
    if (isNotification) {
      if (req.method !== 'notifications/initialized' && req.method !== 'notifications/cancelled') {
        log(`ignoring unknown notification: ${req.method}`);
      }
      return;
    }

    if (shuttingDown) {
      replyError(req.id as string | number, -32603, 'Server is shutting down');
      return;
    }

    switch (req.method) {
      case 'initialize': {
        reply(req.id as string | number, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: opts.name, version: opts.version },
        });
        return;
      }
      case 'ping':
        reply(req.id as string | number, {});
        return;
      case 'tools/list':
        reply(req.id as string | number, {
          tools: [...tools.values()].map((t) => t.definition),
        });
        return;
      case 'tools/call': {
        const params = req.params ?? {};
        const name = params.name;
        if (typeof name !== 'string') {
          replyError(req.id as string | number, -32602, 'tools/call: params.name must be a string');
          return;
        }
        const args = params.arguments;
        const tool = tools.get(name);
        if (!tool) {
          replyError(req.id as string | number, -32602, `Unknown tool: ${name}`);
          return;
        }
        try {
          const output = await tool.handler((args ?? {}) as Record<string, unknown>);
          reply(req.id as string | number, {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          });
        } catch (err) {
          reply(req.id as string | number, {
            content: [{ type: 'text', text: JSON.stringify({ error: (err as Error).message }) }],
            isError: true,
          });
        }
        return;
      }
      default:
        replyError(req.id as string | number, -32601, `Method not found: ${req.method}`);
    }
  }

  let buffer = '';
  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', (chunk: string) => {
    if (shuttingDown) return;
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // -32700 Parse error, no id to reply to.
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      const checked = asRequest(parsed);
      if (!checked.ok) {
        // -32600 Invalid Request. No usable id → null.
        const rawId = (parsed as Record<string, unknown>)?.id;
        const id = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;
        replyError(id, -32600, `Invalid request: ${checked.error}`);
        continue;
      }
      const req = checked.req;
      void handleRequest(req).catch((err) => {
        log(`handler error: ${(err as Error).message}`);
        // req is validated here, so req.id access is safe (R04).
        if (req.id !== undefined && req.id !== null) {
          replyError(req.id, -32603, `Internal error: ${(err as Error).message}`);
        }
      });
    }
  });

  process.stdin.on('end', () => shutdown('stdin EOF'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.stdin.resume();
}
