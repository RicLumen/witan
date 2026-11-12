/**
 * Detail for a fetch transport's HTTP failure.
 *
 * The thrown class and its code stay whatever the caller set. This provides structured metadata and
 * builds the message suffix: the HTTP status, then machine fields from a
 * bounded body prefix. Free-form `error.message` is never copied — it can
 * echo the request. A field that looks like a key or token is dropped.
 * Request headers are not read.
 */
const ERROR_BODY_LIMIT = 8 * 1024;
/** OpenAI type/code/param and Gemini status/code. Identifiers only. */
const MACHINE = /^[A-Za-z0-9_./[\]-]{1,64}$/;
/** Delta-seconds or an HTTP-date. */
const RETRY_AFTER = /^[A-Za-z0-9 :,+-]{1,80}$/;
const FIELD_KEYS = ['type', 'code', 'param', 'status'];
function looksLikeSecret(value) {
    if (/sk-/i.test(value))
        return true;
    if (value.includes('AIza'))
        return true;
    if (/bearer/i.test(value))
        return true;
    // A long base64ish run. Underscores break it, so a snake_case code stays.
    return /[A-Za-z0-9+/]{40,}/.test(value);
}
function safeMachine(value) {
    const text = typeof value === 'number'
        ? (Number.isInteger(value) ? String(value) : undefined)
        : typeof value === 'string' ? value.trim() : undefined;
    if (text === undefined || !MACHINE.test(text) || looksLikeSecret(text))
        return undefined;
    return text;
}
function safeRetryAfter(res) {
    let raw;
    try {
        raw = res.headers.get('retry-after');
    }
    catch {
        return undefined;
    }
    if (raw === null)
        return undefined;
    const text = raw.trim();
    if (!RETRY_AFTER.test(text) || looksLikeSecret(text))
        return undefined;
    return text;
}
function dropBody(body) {
    if (!body)
        return;
    // Do not wait. A body that never produces a chunk must not hold the
    // failure path; the HTTP status is already known.
    body.cancel().catch(() => { });
}
function readOrStop(reader, signal) {
    const pending = reader.read();
    // A deadline can win the race and leave this read unsettled or rejected later.
    pending.catch(() => { });
    if (!signal)
        return pending;
    if (signal.aborted) {
        return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            signal.removeEventListener('abort', onAbort);
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        pending.then((result) => {
            signal.removeEventListener('abort', onAbort);
            resolve(result);
        }, (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
        });
    });
}
async function readBoundedText(res, signal) {
    const body = res.body;
    if (!body)
        return '';
    if (signal?.aborted) {
        dropBody(body);
        throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
    }
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (total < ERROR_BODY_LIMIT) {
            const { done, value } = await readOrStop(reader, signal);
            if (done)
                break;
            if (!value || value.byteLength === 0)
                continue;
            const room = ERROR_BODY_LIMIT - total;
            const piece = value.byteLength > room ? value.subarray(0, room) : value;
            chunks.push(piece.slice());
            total += piece.byteLength;
        }
    }
    finally {
        reader.cancel().catch(() => { });
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
}
function machineFields(body) {
    let parsed;
    try {
        parsed = JSON.parse(body);
    }
    catch {
        return {};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return {};
    const error = parsed.error;
    if (!error || typeof error !== 'object' || Array.isArray(error))
        return {};
    const record = error;
    const fields = {};
    for (const key of FIELD_KEYS) {
        const value = safeMachine(record[key]);
        if (value)
            fields[key] = value;
    }
    return fields;
}
export async function readUpstreamFailure(res, signal) {
    let machine = {};
    if (signal?.aborted) {
        dropBody(res.body);
    }
    else {
        try {
            machine = machineFields(await readBoundedText(res, signal));
        }
        catch {
            // The body could not be read. Machine fields stay empty.
        }
    }
    const fields = Object.entries(machine).map(([key, value]) => `${key}=${value}`);
    const retryAfter = safeRetryAfter(res);
    if (retryAfter)
        fields.push(`retry_after=${retryAfter}`);
    return {
        detail: `HTTP ${res.status}` + (fields.length ? ` (${fields.join(', ')})` : ''),
        status: res.status,
        // Gemini uses a numeric code and a symbolic status.
        upstreamCode: machine.code && !/^\d+$/.test(machine.code)
            ? machine.code : machine.status ?? machine.code ?? machine.type,
        ...(retryAfter ? { retryHeaders: { 'retry-after': retryAfter } } : {}),
    };
}
export async function upstreamErrorDetail(res, signal) {
    return (await readUpstreamFailure(res, signal)).detail;
}
