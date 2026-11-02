/**
 * Native gateway API provider (S3 production wiring, F5).
 *
 * Sends OpenAI-style chat completions through the host-held gateway
 * client — the credential never enters this provider's environment;
 * the forwarder injects it per call. Chat wire only: any other wire
 * protocol is rejected at factory time, never silently misrouted.
 *
 * Tool-free by construction (the request body never carries a tools
 * field), so restricted-read admission passes by construction like
 * the openai-compatible provider.
 */
import type { GatewayClient } from '../../gateway/client.js';
import { type AIProvider, type ChatMessage, type ProviderCallOptions, type ProviderReply, type ProviderStatus } from '../types.js';
/**
 * Structured upstream failure (round-2 fix): unlike a plain Error, it
 * carries the upstream status, the structured code, and the actual
 * upstream send count, so the failure path can meter attempts exactly
 * like the success path's receipt does.
 */
export declare class GatewayUpstreamError extends Error {
    readonly code: string;
    readonly status: number;
    readonly attempts: number;
    constructor(status: number, attempts: number);
}
export interface GatewayApiProviderOptions {
    name: string;
    model: string;
    client: GatewayClient;
    /** Connection origin. Doctor probes it; a refused socket is not an upstream error. */
    endpoint: string;
    /** Incoming path of the profile's chat route (e.g. /v1/chat/completions). */
    incomingPath: string;
    effectiveReasoningEffort?: string;
    /** Re-resolves the connection and checks admission currency. */
    checkConnection: () => Promise<ProviderStatus>;
    /** Generation deadline. Default matches the CLI transports (10 minutes). */
    timeoutMs?: number;
}
export declare class GatewayApiProvider implements AIProvider {
    readonly name: string;
    readonly transport = "gateway";
    readonly toolPolicy: "disabled";
    readonly model: string;
    private readonly client;
    private readonly endpoint;
    private readonly incomingPath;
    private readonly effectiveReasoningEffort?;
    private readonly checkConnection;
    private readonly timeoutMs;
    constructor(opts: GatewayApiProviderOptions);
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply>;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
}
