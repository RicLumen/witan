/**
 * Google Gemini API provider (AI Studio key, incl. free tier).
 *
 * Honesty rules (R05/R09/R17):
 * - Empty API key is a `no_auth` availability state, not a constructor throw.
 * - Availability is checked with a cheap models-list REST call, NOT a
 *   generation — preflight must not consume meaningful quota.
 * - Custom base_url is rejected: this transport uses the official SDK
 *   endpoint. Point an `openai-compatible` participant at a Gemini-
 *   compatible gateway if you need a custom endpoint.
 */
import { GoogleGenerativeAI } from '@google/generative-ai';
import { readUpstreamFailure } from './upstream-error-detail.js';
import { withRetry } from '../../utils/retry.js';
import { abortable, currentSignal, throwIfAborted } from '../../utils/cancellation.js';
import { CallTimeoutError, DEFAULT_CALL_TIMEOUT_MS } from '../deadline.js';
import { assertCompleteGeneration, GenerationCallError, IncompleteGenerationError } from './stop-reason.js';
export class GeminiApiProvider {
    name;
    transport = 'gemini-api';
    /** 纯 chat API：实现从不传递 tools 参数，可验证无工具（受限读证据准入按构造通过）。 */
    toolPolicy = 'disabled';
    model;
    apiKey;
    effectiveReasoningEffort;
    timeoutMs;
    client = null;
    constructor(opts) {
        if (opts.baseURL) {
            throw new Error(`Participant "${opts.name}": gemini-api transport does not support base_url. ` +
                `Use transport "openai-compatible" with a Gemini-compatible endpoint instead.`);
        }
        this.name = opts.name;
        this.model = opts.model;
        this.apiKey = opts.apiKey;
        this.effectiveReasoningEffort = opts.effectiveReasoningEffort;
        this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    }
    getClient() {
        if (!this.apiKey)
            throw new Error(`Gemini API key missing for participant "${this.name}"`);
        if (!this.client)
            this.client = new GoogleGenerativeAI(this.apiKey);
        return this.client;
    }
    async chat(messages, systemPrompt, options) {
        return (await this.chatWithReceipt(messages, systemPrompt, options)).text;
    }
    async chatWithReceipt(messages, systemPrompt, options) {
        const signal = currentSignal(options?.signal);
        throwIfAborted(signal);
        const client = this.getClient();
        const generationConfig = this.effectiveReasoningEffort !== undefined
            ? { thinkingConfig: { thinkingLevel: this.effectiveReasoningEffort } }
            : undefined;
        const model = client.getGenerativeModel({
            model: this.model,
            generationConfig: generationConfig,
            systemInstruction: systemPrompt ? { role: 'user', parts: [{ text: systemPrompt }] } : undefined,
        });
        const history = messages.slice(0, -1).map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
        }));
        const chat = model.startChat({ history });
        const last = messages[messages.length - 1];
        // Same generation bound as the CLI transports, overridable per participant.
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(new CallTimeoutError(this.timeoutMs)), this.timeoutMs);
        const generationSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
        let result;
        try {
            result = await abortable(chat.sendMessage(last.content, { signal: generationSignal }), generationSignal);
        }
        catch (err) {
            // Unverified-failure policy (spec §4): the ORIGINAL error object
            // is rethrown — only a hint is appended to its message, so the
            // SDK error's class and structured fields (status, errorDetails)
            // survive for callers. The request is NEVER retried without the
            // value.
            if (this.effectiveReasoningEffort !== undefined && err.status === 400) {
                const original = err;
                if (!original.message.includes('[witan note:')) {
                    original.message +=
                        ` [witan note: reasoning_effort "${this.effectiveReasoningEffort}" was sent with this request ` +
                            `as thinkingLevel; a strict endpoint may have rejected it. The request was not retried without it.]`;
                }
            }
            throw err;
        }
        finally {
            clearTimeout(timer);
        }
        const response = result.response;
        const usage = result.response.usageMetadata;
        // S0 §5 receipt: the JS SDK response carries usageMetadata but no
        // model field, so reportedModel stays null (receipt did not report
        // one) — never backfilled with the requested name. Built before
        // text() so a truncated candidate still settles reported usage.
        const receipt = {
            requestedModel: this.model,
            reportedModel: null,
            usage: {
                input: usage?.promptTokenCount,
                output: usage?.candidatesTokenCount,
                cached: usage?.cachedContentTokenCount,
                reasoning: usage?.thoughtsTokenCount,
                basis: usage ? 'reported' : 'unknown',
            },
            source: 'direct',
        };
        const candidates = response.candidates;
        if (candidates && candidates.length > 0) {
            // Checked before text(): the SDK returns MAX_TOKENS text and only
            // throws for a subset of filter reasons (SAFETY, RECITATION, LANGUAGE).
            assertCompleteGeneration(this.transport, candidates[0].finishReason, receipt);
        }
        else if (response.promptFeedback?.blockReason) {
            throw new IncompleteGenerationError(this.transport, 'content_filter', response.promptFeedback.blockReason, receipt);
        }
        const text = response.text();
        if (!text.trim())
            throw new GenerationCallError('NO_OUTPUT', 'Gemini returned empty response', receipt);
        return { text, receipt };
    }
    async checkAvailability(options) {
        const signal = currentSignal(options?.signal);
        throwIfAborted(signal);
        if (!this.apiKey) {
            return { available: false, reason: 'no_auth', detail: 'API key not configured' };
        }
        // Cheap non-generation probe: list models. Proves the key is valid
        // without spending generation quota.
        try {
            const res = await withRetry(async () => {
                const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000);
                const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(this.apiKey)}`, { signal: requestSignal });
                if (!response.ok) {
                    const { detail, ...failure } = await readUpstreamFailure(response, requestSignal);
                    throw Object.assign(new Error(`models list ${detail}`), failure);
                }
                return response;
            }, { maxAttempts: 2, signal });
            const body = (await res.json());
            const names = (body.models ?? []).map((m) => m.name ?? '');
            const wanted = this.model.startsWith('models/') ? this.model : `models/${this.model}`;
            const modelListed = names.some((n) => n === wanted || n.endsWith(`/${this.model}`));
            return {
                available: true,
                detail: modelListed
                    ? `key valid, model listed: ${this.model} (generation quota not verified)`
                    : `key valid, model "${this.model}" not in list (generation may still work)`,
            };
        }
        catch (err) {
            throwIfAborted(signal);
            const status = err.status;
            if (status === 400 || status === 403) {
                return { available: false, reason: 'no_auth', detail: `models list rejected (HTTP ${status})` };
            }
            if (status === 429) {
                return { available: false, reason: 'quota_exhausted', detail: 'rate limited during availability check' };
            }
            return { available: false, reason: 'error', detail: err.message?.slice(0, 200) };
        }
    }
}
