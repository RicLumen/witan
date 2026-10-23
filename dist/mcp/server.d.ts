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
    /**
     * P2-4: current persistence mode, read at the unified response
     * layer so EVERY tool error (validation, unknown job, failed-state
     * refusal) carries it — no handler needs to mutate its error.
     */
    persistenceAnnotation?: () => 'volatile' | 'failed' | undefined;
}
/**
 * P2-4: build the tools/call error payload. The persistence mode is
 * read at the unified response layer so EVERY tool error (validation,
 * unknown job, failed-state refusal) carries it; a stale per-error
 * attachment is only a fallback.
 */
export declare function toolErrorPayload(err: unknown, persistenceAnnotation?: () => 'volatile' | 'failed' | undefined): Record<string, unknown>;
/**
 * Round-3 P2: the tools/call dispatch as a pure, testable unit — the
 * single place where a tool handler's throw becomes an MCP error
 * response. Exported so tests can verify the COMPLETE response object
 * (isError + annotated payload), not just the payload builder.
 */
export declare function dispatchToolCall(opts: Pick<McpServerOptions, 'persistenceAnnotation'>, tool: {
    definition: ToolDefinition;
    handler: ToolHandler;
}, args: Record<string, unknown>): Promise<{
    content: {
        type: string;
        text: string;
    }[];
    isError?: true;
}>;
export declare const MAX_INPUT_FRAME_BYTES: number;
/** Incremental newline framing; discard an oversized frame through its delimiter. */
export declare class InputFrameParser {
    private readonly onFrame;
    private readonly onError;
    private buffer;
    private bytes;
    private discarding;
    get bufferedBytes(): number;
    constructor(onFrame: (line: string) => void, onError: (response: {
        jsonrpc: '2.0';
        id: null;
        error: {
            code: number;
            message: string;
        };
    }) => void);
    push(chunk: string): void;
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
