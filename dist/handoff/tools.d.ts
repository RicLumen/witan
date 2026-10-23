/**
 * MCP tool surface for the handoff & receipts protocol.
 * Handlers are thin: strict validation, then a synchronous store call.
 */
import type { Job } from '../mcp/jobs.js';
import { HandoffStore } from './store.js';
interface ToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
}
export declare const HANDOFF_TOOL_DEFINITIONS: ToolDefinition[];
export declare function buildHandoffTools(store: HandoffStore, getJob: (id: string) => Job | undefined, opts?: {
    persistenceAnnotation?: () => 'volatile' | 'failed' | undefined;
}): {
    definition: ToolDefinition;
    handler: (args: Record<string, unknown>) => Promise<unknown>;
}[];
export {};
