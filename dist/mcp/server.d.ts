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
}
export declare function runMcpServer(opts: McpServerOptions): void;
