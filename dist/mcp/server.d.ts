export interface JsonRpcRequest {
    jsonrpc: '2.0';
    id?: string | number;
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
    onShutdown?: () => void | Promise<void>;
}
/** Validate a parsed JSON value as a JSON-RPC request/notification (R04). Exported for testing. */
export declare function asRequest(value: unknown): {
    ok: true;
    req: JsonRpcRequest;
} | {
    ok: false;
    error: string;
};
export declare function runMcpServer(opts: McpServerOptions): Promise<void>;
