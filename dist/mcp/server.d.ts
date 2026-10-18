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
    tools: {
        definition: ToolDefinition;
        handler: ToolHandler;
    }[];
    onLog?: (msg: string) => void;
    /** Called during shutdown; use to cancel/reap work the server doesn't own. */
    onShutdown?: () => void;
}
/** Validate a parsed JSON value as a JSON-RPC request/notification (R04). Exported for testing. */
export declare function asRequest(value: unknown): {
    ok: true;
    req: JsonRpcRequest;
} | {
    ok: false;
    error: string;
};
export declare function runMcpServer(opts: McpServerOptions): void;
