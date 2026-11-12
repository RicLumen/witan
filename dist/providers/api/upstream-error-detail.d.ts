/**
 * Detail for a fetch transport's HTTP failure.
 *
 * The thrown class and its code stay whatever the caller set. This provides structured metadata and
 * builds the message suffix: the HTTP status, then machine fields from a
 * bounded body prefix. Free-form `error.message` is never copied — it can
 * echo the request. A field that looks like a key or token is dropped.
 * Request headers are not read.
 */
/**
 * `HTTP 429`, or `HTTP 429 (type=..., code=..., retry_after=...)` when the
 * body yields whitelisted fields. A failed read or a non-JSON body is the
 * status alone (Retry-After still counts; it is not part of the body).
 */
export interface UpstreamFailure {
    detail: string;
    status: number;
    upstreamCode?: string;
    retryHeaders?: {
        'retry-after': string;
    };
}
export declare function readUpstreamFailure(res: Response, signal?: AbortSignal): Promise<UpstreamFailure>;
export declare function upstreamErrorDetail(res: Response, signal?: AbortSignal): Promise<string>;
