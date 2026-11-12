/**
 * Official OpenAI Responses transport.
 *
 * One POST to https://api.openai.com/v1/responses for both a Sign in
 * with ChatGPT access token and an API key. The body is stream:true and
 * store:false. Only a response.completed event with output text is an
 * answer. Incomplete, failed, and a stream that ends early fail closed
 * and do not return partial text. A refused connection is
 * local-unreachable, not an upstream error. Deliberators send no tools.
 */
import type { AuthInjector } from '../../gateway/forwarder.js';
import type { AIProvider, ChatMessage, ProviderCallOptions, ProviderReceipt, ProviderReply, ProviderStatus } from '../types.js';
import { GenerationCallError } from './stop-reason.js';
import { type UpstreamFailure } from './upstream-error-detail.js';
export declare const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
export declare const OPENAI_MODELS_URL = "https://api.openai.com/v1/models";
export declare const FORBIDDEN_BODY_KEYS: readonly ["tools", "background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "multi_agent", "prompt", "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation", "user", "previous_response_id", "reasoning_effort"];
export type ResponsesFailureCode = 'LOCAL_UNREACHABLE' | 'UPSTREAM_AUTH_REJECTED' | 'UPSTREAM_ERROR' | 'INCOMPLETE' | 'FAILED' | 'NO_OUTPUT';
export declare class ResponsesCallError extends GenerationCallError {
    readonly code: ResponsesFailureCode;
    readonly status?: number;
    readonly retryHeaders?: UpstreamFailure['retryHeaders'];
    readonly attempts?: number;
    readonly upstreamCode?: string;
    constructor(code: ResponsesFailureCode, message: string, extra?: Partial<Omit<UpstreamFailure, 'detail'>> & {
        attempts?: number;
        receipt?: ProviderReceipt;
    });
}
export interface OpenAIResponsesProviderOptions {
    name: string;
    model: string;
    auth: AuthInjector;
    credentialKind: 'api-key' | 'oauth';
    effectiveReasoningEffort?: string;
    checkConnection: () => Promise<ProviderStatus>;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
}
export declare function isLocalFailure(err: unknown): boolean;
/** OAuth access tokens must carry the direct-use scope. API keys are not JWTs. */
export declare function assertDirectUseScope(token: string): void;
export declare function responsesRequestBody(model: string, messages: ChatMessage[], systemPrompt: string | undefined, effort: string | undefined): Record<string, unknown>;
/**
 * Text on the completed response. The top-level output_text string wins.
 * If that field is absent, output_text parts of the completed output are
 * the same completed object, not streamed deltas. Deltas are never read.
 */
export declare function completedOutputText(response: Record<string, unknown>): string | undefined;
export declare class OpenAIResponsesProvider implements AIProvider {
    readonly name: string;
    readonly transport = "openai-responses";
    readonly toolPolicy: "disabled";
    readonly model: string;
    private readonly auth;
    private readonly credentialKind;
    private readonly effectiveReasoningEffort?;
    private readonly checkConnection;
    private readonly timeoutMs;
    private readonly fetchFn;
    constructor(opts: OpenAIResponsesProviderOptions);
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply>;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
    private post;
}
