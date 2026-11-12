/**
 * Official Gemini API transport (streamGenerateContent).
 *
 * One origin, https://generativelanguage.googleapis.com. The model id is
 * a single path segment under /v1beta/models/{model}:streamGenerateContent
 * with alt=sse. An API key travels only in the key query parameter. An
 * OAuth access token is Bearer, and x-goog-user-project is the credential's
 * account id when the user stored a Cloud project. No Vertex host, no
 * v1internal path, no borrowed gemini-cli client id.
 *
 * Only a final STOP with non-thought text is an answer. CONTINUATION
 * starts another hop with the same body plus continuationToken; hop text
 * is not copied into contents. MAX_TOKENS, OTHER, and safety stops fail
 * closed and do not return the text already seen. A refused connection
 * is local-unreachable.
 */
import type { AuthInjector } from '../../gateway/forwarder.js';
import type { AIProvider, ChatMessage, ProviderCallOptions, ProviderReceipt, ProviderReply, ProviderStatus, ReceiptUsage } from '../types.js';
import { GenerationCallError } from './stop-reason.js';
import { type UpstreamFailure } from './upstream-error-detail.js';
export declare const GEMINI_ORIGIN = "https://generativelanguage.googleapis.com";
export declare const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
/** Loop guard. Not a token budget and not a raised maxOutputTokens. */
export declare const MAX_CONTINUATION_HOPS = 32;
export declare const FORBIDDEN_BODY_KEYS: readonly ["tools", "toolConfig", "tool_config", "temperature", "topP", "top_p", "topK", "top_k", "maxOutputTokens", "max_output_tokens", "includeThoughts", "candidateCount"];
export declare class GeminiCallError extends GenerationCallError {
    readonly status?: number;
    readonly retryHeaders?: UpstreamFailure['retryHeaders'];
    readonly upstreamCode?: string;
    constructor(code: string, message: string, extra?: Partial<Omit<UpstreamFailure, 'detail'>> & {
        receipt?: ProviderReceipt;
    });
}
export interface GeminiGenerateProviderOptions {
    name: string;
    model: string;
    auth: AuthInjector;
    credentialKind: 'api-key' | 'oauth';
    effectiveReasoningEffort?: string;
    checkConnection: () => Promise<ProviderStatus>;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
}
export declare function geminiModelSegment(model: string): string;
export declare function geminiStreamUrl(model: string, apiKey?: string): string;
export declare function geminiRequestBody(messages: ChatMessage[], systemPrompt: string | undefined, effort: string | undefined, continuationToken?: string): Record<string, unknown>;
export declare function isLocalFailure(err: unknown): boolean;
/** Sum a field only when every hop reported it. A missing hop metadata makes the total unknown. */
export declare function combineHopUsage(hops: ReceiptUsage[]): ReceiptUsage;
export declare class GeminiGenerateProvider implements AIProvider {
    readonly name: string;
    readonly transport = "gemini-generate";
    readonly toolPolicy: "disabled";
    readonly model: string;
    private readonly auth;
    private readonly credentialKind;
    private readonly effectiveReasoningEffort?;
    private readonly checkConnection;
    private readonly timeoutMs;
    private readonly fetchFn;
    private attempts;
    constructor(opts: GeminiGenerateProviderOptions);
    chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;
    chatWithReceipt(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply>;
    checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
    private authorized;
    private post;
}
