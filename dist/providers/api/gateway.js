import { probeEndpoint } from '../reachability.js';
import { currentSignal, throwIfAborted } from '../../utils/cancellation.js';
import { CallTimeoutError, DEFAULT_CALL_TIMEOUT_MS } from '../deadline.js';
import { upstreamReportedFrom, } from '../types.js';
import { assertCompleteGeneration, GenerationCallError } from './stop-reason.js';
/**
 * Structured upstream failure (round-2 fix): unlike a plain Error, it
 * carries the upstream status, the structured code, and the actual
 * upstream send count, so the failure path can meter attempts exactly
 * like the success path's receipt does.
 */
export class GatewayUpstreamError extends Error {
    code;
    status;
    attempts;
    constructor(status, attempts) {
        super(`gateway upstream error: ${status}`);
        this.name = 'GatewayUpstreamError';
        this.status = status;
        this.attempts = attempts;
        this.code = status === 401 ? 'UPSTREAM_AUTH_REJECTED' : 'UPSTREAM_ERROR';
    }
}
function headerText(headers, name) {
    const value = headers[name];
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== 'string')
        return undefined;
    const trimmed = raw.trim();
    return trimmed || undefined;
}
export class GatewayApiProvider {
    name;
    transport = 'gateway';
    toolPolicy = 'disabled';
    model;
    client;
    endpoint;
    incomingPath;
    effectiveReasoningEffort;
    checkConnection;
    timeoutMs;
    constructor(opts) {
        this.name = opts.name;
        this.model = opts.model;
        this.client = opts.client;
        this.endpoint = opts.endpoint;
        this.incomingPath = opts.incomingPath;
        this.effectiveReasoningEffort = opts.effectiveReasoningEffort;
        this.checkConnection = opts.checkConnection;
        this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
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
        const input = [];
        if (systemPrompt)
            input.push({ role: 'system', content: systemPrompt });
        for (const m of messages) {
            input.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
        }
        const body = { model: this.model, messages: input };
        if (this.effectiveReasoningEffort !== undefined)
            body.reasoning_effort = this.effectiveReasoningEffort;
        try {
            const res = await this.client.send({
                method: 'POST',
                path: this.incomingPath,
                headers: { 'content-type': 'application/json' },
                body: Buffer.from(JSON.stringify(body)),
                signal,
            });
            if (res.status >= 400) {
                throw new GatewayUpstreamError(res.status, res.attempts);
            }
            const chunks = [];
            // A stalled body is the same hang as a stalled handshake. Destroy
            // the stream when the deadline (or the caller) aborts.
            const stopBody = () => { res.body.destroy(); };
            signal.addEventListener('abort', stopBody, { once: true });
            try {
                for await (const chunk of res.body) {
                    throwIfAborted(signal);
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                }
            }
            finally {
                signal.removeEventListener('abort', stopBody);
            }
            let parsed;
            try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            }
            catch {
                throw new Error('gateway upstream returned a non-JSON chat response');
            }
            const choice = parsed.choices?.[0];
            const usage = parsed.usage;
            const upstreamReported = upstreamReportedFrom(parsed.upstream_reported);
            const reportedProvider = headerText(res.headers, 'x-magpie-provider');
            const reportedGatewayModel = headerText(res.headers, 'x-magpie-model');
            const gatewayReported = reportedProvider || reportedGatewayModel
                ? {
                    ...(reportedProvider ? { provider: reportedProvider } : {}),
                    ...(reportedGatewayModel ? { model: reportedGatewayModel } : {}),
                }
                : undefined;
            // This transport is the gateway. The receipt source is that fact.
            // A participant receipt_source does not relabel it (UAA-L06).
            const receipt = {
                requestedModel: this.model,
                reportedModel: typeof parsed.model === 'string' && parsed.model ? parsed.model : null,
                usage: {
                    input: usage?.prompt_tokens,
                    output: usage?.completion_tokens,
                    cached: usage?.prompt_tokens_details?.cached_tokens ?? undefined,
                    reasoning: usage?.completion_tokens_details?.reasoning_tokens ?? undefined,
                    basis: usage ? 'reported' : 'unknown',
                },
                responseId: typeof parsed.id === 'string' && parsed.id ? parsed.id : undefined,
                source: 'gateway',
                attempts: res.attempts,
                ...(upstreamReported !== undefined ? { upstreamReported } : {}),
                ...(gatewayReported ? { gatewayReported } : {}),
            };
            assertCompleteGeneration(this.transport, choice?.finish_reason, receipt);
            const text = choice?.message?.content ?? '';
            if (!text.trim())
                throw new GenerationCallError('NO_OUTPUT', 'Empty response from gateway endpoint', receipt);
            return { text, receipt };
        }
        catch (err) {
            // The caller's abort is the caller's error. Our deadline is a
            // failed attempt with a stable message.
            if (caller?.aborted)
                throw err;
            if (deadline.signal.aborted)
                throw new CallTimeoutError(this.timeoutMs);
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
        throwIfAborted(signal);
        const reach = await probeEndpoint(this.endpoint);
        if (reach === 'local-unreachable') {
            return { available: false, reason: 'local-unreachable', detail: 'local-unreachable: local service unreachable' };
        }
        return status;
    }
}
