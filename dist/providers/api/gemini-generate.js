import { AuthError } from '../../auth/errors.js';
import { currentSignal, throwIfAborted } from '../../utils/cancellation.js';
import { CallTimeoutError, DEFAULT_CALL_TIMEOUT_MS } from '../deadline.js';
import { assertCompleteGeneration, GenerationCallError, IncompleteGenerationError } from './stop-reason.js';
import { readUpstreamFailure } from './upstream-error-detail.js';
export const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
export const GEMINI_MODELS_URL = `${GEMINI_ORIGIN}/v1beta/models`;
/** Loop guard. Not a token budget and not a raised maxOutputTokens. */
export const MAX_CONTINUATION_HOPS = 32;
export const FORBIDDEN_BODY_KEYS = [
    'tools', 'toolConfig', 'tool_config', 'temperature', 'topP', 'top_p', 'topK', 'top_k',
    'maxOutputTokens', 'max_output_tokens', 'includeThoughts', 'candidateCount',
];
const LOCAL_CODES = new Set([
    'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL',
    'ETIMEDOUT', 'EPIPE', 'ENETDOWN', 'EHOSTDOWN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT', 'EPROTO', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);
export class GeminiCallError extends GenerationCallError {
    status;
    retryHeaders;
    upstreamCode;
    constructor(code, message, extra = {}) {
        super(code, message, extra.receipt);
        this.name = 'GeminiCallError';
        this.status = extra.status;
        this.retryHeaders = extra.retryHeaders;
        this.upstreamCode = extra.upstreamCode;
    }
}
export function geminiModelSegment(model) {
    if (typeof model !== 'string' || !model || model !== model.trim()) {
        throw new GeminiCallError('INCOMPLETE', 'gemini-generate model id is not a single path segment');
    }
    if (model.includes('/') || model.includes('\\') || model.includes('..') || model.includes(':')) {
        throw new GeminiCallError('INCOMPLETE', 'gemini-generate model id is not a single path segment');
    }
    return model;
}
export function geminiStreamUrl(model, apiKey) {
    const url = new URL(`${GEMINI_ORIGIN}/v1beta/models/${encodeURIComponent(geminiModelSegment(model))}:streamGenerateContent`);
    url.searchParams.set('alt', 'sse');
    if (apiKey !== undefined)
        url.searchParams.set('key', apiKey);
    return url.toString();
}
export function geminiRequestBody(messages, systemPrompt, effort, continuationToken) {
    const systemParts = [];
    if (systemPrompt)
        systemParts.push(systemPrompt);
    const contents = [];
    for (const message of messages) {
        if (message.role === 'system') {
            if (message.content)
                systemParts.push(message.content);
            continue;
        }
        contents.push({
            role: message.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: message.content }],
        });
    }
    const body = { contents };
    if (systemParts.length > 0) {
        body.systemInstruction = { parts: systemParts.map((text) => ({ text })) };
    }
    if (effort !== undefined)
        body.generationConfig = { thinkingConfig: { thinkingLevel: effort } };
    if (continuationToken !== undefined)
        body.continuationToken = continuationToken;
    return body;
}
function causeCode(err) {
    let current = err;
    for (let i = 0; i < 5 && current && typeof current === 'object'; i++) {
        const code = current.code;
        if (typeof code === 'string')
            return code;
        current = current.cause;
    }
    return undefined;
}
export function isLocalFailure(err) {
    const code = causeCode(err);
    if (code && LOCAL_CODES.has(code))
        return true;
    return err instanceof TypeError && code !== 'ABORT_ERR' && code !== 'ERR_ABORTED';
}
function numberField(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function usageFromMetadata(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return { basis: 'unknown' };
    const record = value;
    const usage = { basis: 'reported' };
    const input = numberField(record.promptTokenCount);
    const output = numberField(record.candidatesTokenCount);
    const cached = numberField(record.cachedContentTokenCount);
    const reasoning = numberField(record.thoughtsTokenCount);
    if (input !== undefined)
        usage.input = input;
    if (output !== undefined)
        usage.output = output;
    if (cached !== undefined)
        usage.cached = cached;
    if (reasoning !== undefined)
        usage.reasoning = reasoning;
    return usage;
}
/** Sum a field only when every hop reported it. A missing hop metadata makes the total unknown. */
export function combineHopUsage(hops) {
    if (hops.length === 0 || hops.some((hop) => hop.basis !== 'reported'))
        return { basis: 'unknown' };
    const usage = { basis: 'reported' };
    for (const key of ['input', 'output', 'cached', 'reasoning']) {
        if (hops.every((hop) => typeof hop[key] === 'number')) {
            usage[key] = hops.reduce((sum, hop) => sum + hop[key], 0);
        }
    }
    return usage;
}
function receiptFrom(model, hops, reportedModel, responseId, attempts) {
    const receipt = {
        requestedModel: model,
        reportedModel,
        usage: combineHopUsage(hops),
        source: 'direct',
        attempts,
        hops: hops.map((usage) => ({ usage })),
    };
    if (responseId)
        receipt.responseId = responseId;
    return receipt;
}
function reasonToken(value) {
    const trimmed = value.trim();
    return /^[A-Za-z0-9_]+$/.test(trimmed) ? trimmed.toUpperCase() : 'unrecognized';
}
function chunkView(event) {
    const view = { text: '', functionCall: false, hadCandidate: false };
    const usage = usageFromMetadata(event.usageMetadata);
    if (usage.basis === 'reported')
        view.usage = usage;
    if (typeof event.modelVersion === 'string' && event.modelVersion)
        view.modelVersion = event.modelVersion;
    if (typeof event.responseId === 'string' && event.responseId)
        view.responseId = event.responseId;
    const feedback = event.promptFeedback;
    if (feedback && typeof feedback === 'object' && !Array.isArray(feedback)) {
        const block = feedback.blockReason;
        if (typeof block === 'string' && block.trim())
            view.blockReason = block.trim();
    }
    const candidates = event.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0)
        return view;
    const candidate = candidates[0];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
        return view;
    view.hadCandidate = true;
    const typed = candidate;
    if (typeof typed.finishReason === 'string' && typed.finishReason.trim())
        view.finishReason = reasonToken(typed.finishReason);
    if (typeof typed.continuationToken === 'string' && typed.continuationToken)
        view.continuationToken = typed.continuationToken;
    const content = typed.content;
    if (content && typeof content === 'object' && !Array.isArray(content)) {
        const parts = content.parts;
        if (Array.isArray(parts)) {
            const texts = [];
            for (const part of parts) {
                if (!part || typeof part !== 'object')
                    continue;
                const item = part;
                if (item.functionCall !== undefined || item.function_call !== undefined)
                    view.functionCall = true;
                if (item.thought === true)
                    continue;
                if (typeof item.text === 'string' && item.text)
                    texts.push(item.text);
            }
            view.text = texts.join('');
        }
    }
    return view;
}
class StreamDropped extends Error {
    token;
    confirmedText;
    constructor(token, confirmedText) {
        super('gemini-generate stream ended before a finishReason');
        this.token = token;
        this.confirmedText = confirmedText;
        this.name = 'StreamDropped';
    }
}
async function cancelBody(res) {
    try {
        await res.body?.cancel();
    }
    catch {
        // The status is already known. The body is not an error message.
    }
}
/**
 * Read one hop. A continuationToken confirms the chunks seen so far.
 * Text after that token stays pending until the next token or a
 * finishReason. A stream that ends without finishReason drops the
 * pending text.
 */
async function readHop(stream, signal, token) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let data = [];
    let confirmed = '';
    let pending = '';
    let seenToken;
    let functionCall = false;
    let usage = { basis: 'unknown' };
    let modelVersion;
    let responseId;
    let blockReason;
    let hadCandidate = false;
    const onAbort = () => { reader.cancel().catch(() => { }); };
    signal.addEventListener('abort', onAbort, { once: true });
    const apply = (raw) => {
        if (raw === '[DONE]')
            return { done: false };
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            throw new GeminiCallError('INCOMPLETE', 'gemini-generate stream ended before a finishReason');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new GeminiCallError('INCOMPLETE', 'gemini-generate stream ended before a finishReason');
        }
        const view = chunkView(parsed);
        if (view.usage)
            usage = view.usage;
        if (view.modelVersion)
            modelVersion = view.modelVersion;
        if (view.responseId)
            responseId = view.responseId;
        if (view.blockReason)
            blockReason = view.blockReason;
        if (view.hadCandidate)
            hadCandidate = true;
        if (view.functionCall)
            functionCall = true;
        if (view.continuationToken)
            seenToken = view.continuationToken;
        if (view.finishReason) {
            pending += view.text;
            return { done: true, finishReason: view.finishReason, text: confirmed + pending };
        }
        if (view.continuationToken) {
            confirmed += pending + view.text;
            pending = '';
            return { done: false };
        }
        pending += view.text;
        return { done: false };
    };
    const take = () => {
        const raw = data.join('\n');
        data = [];
        if (raw === '')
            return undefined;
        return apply(raw);
    };
    try {
        for (;;) {
            throwIfAborted(signal);
            let next;
            try {
                next = await reader.read();
            }
            catch (err) {
                throwIfAborted(signal);
                if (isLocalFailure(err) || err instanceof TypeError)
                    throw new StreamDropped(seenToken ?? token, confirmed);
                throw err;
            }
            if (next.done)
                break;
            buf += decoder.decode(next.value, { stream: true });
            for (;;) {
                const nl = buf.indexOf('\n');
                if (nl < 0)
                    break;
                let line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                if (line.endsWith('\r'))
                    line = line.slice(0, -1);
                if (line === '') {
                    const event = take();
                    if (event?.done) {
                        await reader.cancel().catch(() => { });
                        return {
                            finishReason: event.finishReason,
                            continuationToken: seenToken,
                            text: event.text ?? '',
                            functionCall,
                            usage,
                            modelVersion,
                            responseId,
                            blockReason,
                            hadCandidate,
                        };
                    }
                    continue;
                }
                if (line.startsWith(':'))
                    continue;
                if (line.startsWith('data:'))
                    data.push(line.slice('data:'.length).trimStart());
            }
        }
        if (data.length > 0) {
            const event = take();
            if (event?.done) {
                return {
                    finishReason: event.finishReason,
                    continuationToken: seenToken,
                    text: event.text ?? '',
                    functionCall,
                    usage,
                    modelVersion,
                    responseId,
                    blockReason,
                    hadCandidate,
                };
            }
        }
    }
    finally {
        signal.removeEventListener('abort', onAbort);
    }
    if (blockReason && !hadCandidate) {
        return {
            finishReason: undefined,
            continuationToken: seenToken,
            text: '',
            functionCall,
            usage,
            modelVersion,
            responseId,
            blockReason,
            hadCandidate,
        };
    }
    throw new StreamDropped(seenToken ?? token, confirmed);
}
function authRejected(err) {
    return err instanceof AuthError && (err.code === 'UPSTREAM_AUTH_REJECTED'
        || err.code === 'AUTH_RELOGIN_REQUIRED'
        || err.code === 'AUTH_REFRESH_UNCERTAIN'
        || err.code === 'AUTH_CONFIG_INVALID'
        || err.code === 'AUTH_TEMPORARY');
}
export class GeminiGenerateProvider {
    name;
    transport = 'gemini-generate';
    toolPolicy = 'disabled';
    model;
    auth;
    credentialKind;
    effectiveReasoningEffort;
    checkConnection;
    timeoutMs;
    fetchFn;
    attempts = 0;
    constructor(opts) {
        this.name = opts.name;
        this.model = opts.model;
        geminiModelSegment(opts.model);
        this.auth = opts.auth;
        this.credentialKind = opts.credentialKind;
        this.effectiveReasoningEffort = opts.effectiveReasoningEffort;
        this.checkConnection = opts.checkConnection;
        this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
        this.fetchFn = opts.fetchFn ?? globalThis.fetch;
    }
    async chat(messages, systemPrompt, options) {
        return (await this.chatWithReceipt(messages, systemPrompt, options)).text;
    }
    async chatWithReceipt(messages, systemPrompt, options) {
        const caller = currentSignal(options?.signal);
        throwIfAborted(caller);
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(new CallTimeoutError(this.timeoutMs)), this.timeoutMs);
        const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
        this.attempts = 0;
        let token;
        let resumed = false;
        const committed = [];
        const hops = [];
        let reportedModel = null;
        let responseId;
        const receiptNow = () => receiptFrom(this.model, hops, reportedModel, responseId, this.attempts);
        try {
            for (;;) {
                if (hops.length >= MAX_CONTINUATION_HOPS) {
                    throw new GeminiCallError('CONTINUATION', 'gemini-generate continuation did not finish', { receipt: receiptNow() });
                }
                const body = geminiRequestBody(messages, systemPrompt, this.effectiveReasoningEffort, token);
                let res;
                try {
                    res = await this.post(JSON.stringify(body), signal);
                }
                catch (err) {
                    if (err instanceof GeminiCallError || err instanceof IncompleteGenerationError)
                        throw err;
                    if (isLocalFailure(err)) {
                        throw new GeminiCallError('LOCAL_UNREACHABLE', 'gemini-generate local-unreachable', { receipt: hops.length ? receiptNow() : undefined });
                    }
                    throw err;
                }
                if (!res.body) {
                    throw new GeminiCallError('INCOMPLETE', 'gemini-generate stream ended before a finishReason', { receipt: receiptNow() });
                }
                let hop;
                try {
                    hop = await readHop(res.body, signal, token);
                }
                catch (err) {
                    if (err instanceof StreamDropped) {
                        if (err.token && !resumed) {
                            resumed = true;
                            token = err.token;
                            if (err.confirmedText)
                                committed.push(err.confirmedText);
                            continue;
                        }
                        throw new GeminiCallError('INCOMPLETE', 'gemini-generate stream ended before a finishReason', { receipt: receiptNow() });
                    }
                    if (err instanceof GeminiCallError && !err.receipt) {
                        throw new GeminiCallError(err.code, err.message, { status: err.status, receipt: receiptNow() });
                    }
                    throw err;
                }
                hops.push(hop.usage);
                if (hop.modelVersion)
                    reportedModel = hop.modelVersion;
                if (hop.responseId)
                    responseId = hop.responseId;
                const receipt = receiptNow();
                if (hop.blockReason && !hop.finishReason) {
                    throw new IncompleteGenerationError(this.transport, 'content_filter', hop.blockReason, receipt);
                }
                const reason = hop.finishReason ?? '';
                if (reason === 'CONTINUATION') {
                    if (!hop.continuationToken) {
                        throw new GeminiCallError('CONTINUATION', 'gemini-generate continuation did not finish', { receipt });
                    }
                    token = hop.continuationToken;
                    resumed = false;
                    if (hop.text)
                        committed.push(hop.text);
                    continue;
                }
                if (reason === 'OTHER') {
                    throw new GeminiCallError('OTHER', 'gemini-generate finishReason OTHER', { receipt });
                }
                if (reason === 'STOP') {
                    if (hop.text)
                        committed.push(hop.text);
                    const text = committed.join('');
                    if (hop.functionCall && !text.trim()) {
                        throw new GeminiCallError('NO_OUTPUT', 'gemini-generate response had no text answer', { receipt });
                    }
                    if (!text.trim()) {
                        throw new GeminiCallError('NO_OUTPUT', 'gemini-generate response had no text answer', { receipt });
                    }
                    return { text, receipt };
                }
                assertCompleteGeneration(this.transport, reason, receipt);
                throw new GeminiCallError('INCOMPLETE', `gemini-generate finishReason ${reason || 'missing'}`, { receipt });
            }
        }
        catch (err) {
            if (caller?.aborted)
                throw err;
            if (deadline.signal.aborted && !(err instanceof CallTimeoutError))
                throw new CallTimeoutError(this.timeoutMs);
            if (err instanceof GeminiCallError || err instanceof IncompleteGenerationError || err instanceof GenerationCallError || err instanceof CallTimeoutError)
                throw err;
            if (authRejected(err)) {
                throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: 401, receipt: hops.length ? receiptNow() : undefined });
            }
            if (isLocalFailure(err)) {
                throw new GeminiCallError('LOCAL_UNREACHABLE', 'gemini-generate local-unreachable', { receipt: hops.length ? receiptNow() : undefined });
            }
            throw err;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async checkAvailability(options) {
        const signal = currentSignal(options?.signal);
        throwIfAborted(signal);
        const status = await this.checkConnection();
        if (!status.available)
            return status;
        try {
            const lease = await this.auth.acquire(signal ?? AbortSignal.timeout(this.timeoutMs));
            const { url, headers } = this.authorized(GEMINI_MODELS_URL, lease, true);
            const res = await this.fetchFn(url, {
                method: 'GET',
                headers,
                redirect: 'error',
                signal: signal ?? AbortSignal.timeout(this.timeoutMs),
            });
            await cancelBody(res);
            if (res.status === 400 || res.status === 401 || res.status === 403) {
                return { available: false, reason: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
            }
            if (!res.ok)
                return { available: false, reason: 'error', detail: `models list HTTP ${res.status}` };
            return { available: true, detail: 'endpoint reachable, model list ok (generation quota not verified)' };
        }
        catch (err) {
            throwIfAborted(signal);
            if (isLocalFailure(err)) {
                return { available: false, reason: 'local-unreachable', detail: 'local-unreachable: local service unreachable' };
            }
            return { available: false, reason: 'error', detail: 'models list failed' };
        }
    }
    authorized(base, lease, listing) {
        const headers = {
            accept: listing ? 'application/json' : 'text/event-stream',
        };
        if (!listing)
            headers['content-type'] = 'application/json';
        lease.apply(headers);
        delete headers['chatgpt-account-id'];
        const authorization = headers.authorization ?? '';
        const secret = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
        delete headers.authorization;
        if (this.credentialKind === 'api-key') {
            delete headers['x-goog-user-project'];
            if (!secret)
                throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: 401 });
            const url = new URL(base);
            url.searchParams.set('key', secret);
            if (!listing)
                url.searchParams.set('alt', 'sse');
            return { url: url.toString(), headers };
        }
        if (!secret)
            throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: 401 });
        headers.authorization = `Bearer ${secret}`;
        const url = new URL(base);
        if (!listing)
            url.searchParams.set('alt', 'sse');
        return { url: url.toString(), headers };
    }
    async post(body, signal) {
        const send = async (lease) => {
            const { url, headers } = this.authorized(geminiStreamUrl(this.model), lease, false);
            this.attempts += 1;
            return this.fetchFn(url, { method: 'POST', headers, body, redirect: 'error', signal });
        };
        const first = await this.auth.acquire(signal);
        let res = await send(first);
        if (res.status === 401) {
            await cancelBody(res);
            let next;
            try {
                next = await this.auth.afterUnauthorized(first, signal);
            }
            catch (err) {
                if (authRejected(err)) {
                    throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: 401 });
                }
                throw err;
            }
            res = await send(next);
        }
        if (res.status === 401 || res.status === 403) {
            await cancelBody(res);
            throw new GeminiCallError('UPSTREAM_AUTH_REJECTED', 'gemini-generate upstream auth rejected', { status: res.status });
        }
        if (res.status >= 400) {
            const { detail, ...failure } = await readUpstreamFailure(res, signal);
            const error = new GeminiCallError('UPSTREAM_ERROR', `gemini-generate upstream error: ${detail}`, failure);
            if (res.status === 400 && this.effectiveReasoningEffort !== undefined) {
                error.message +=
                    ` [witan note: thinkingLevel "${this.effectiveReasoningEffort}" was sent with this request; ` +
                        'a strict endpoint may have rejected it. The request was not retried without it.]';
            }
            throw error;
        }
        return res;
    }
}
