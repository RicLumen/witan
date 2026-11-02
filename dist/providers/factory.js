import { originalReasoningEffort } from '../config/loader.js';
import { diagnoseReasoningEffort } from '../models/catalog.js';
import { isAdmissibleProvider } from '../admission/evidence.js';
import { CodexCliProvider } from './cli/codex.js';
import { ClaudeCodeProvider } from './cli/claude-code.js';
import { GeminiApiProvider } from './api/gemini.js';
import { OpenAICompatibleProvider } from './api/openai-compatible.js';
import { GatewayApiProvider } from './api/gateway.js';
import { OpenAIResponsesProvider } from './api/openai-responses.js';
import { GeminiGenerateProvider, GEMINI_ORIGIN } from './api/gemini-generate.js';
import { MockProvider } from './mock.js';
import { createGatewayClient } from '../gateway/client.js';
import { compileRoutes } from '../gateway/routes.js';
import { getProfile } from '../gateway/profiles.js';
import { managerToInjector } from '../gateway/token-injector.js';
import { AuthError } from '../auth/errors.js';
import { checkConnectionAdmissible } from '../connections/admission.js';
import { resolveConnection } from '../connections/auth-resolver.js';
import { currentSignal, throwIfAborted } from '../utils/cancellation.js';
import { resolveCallTimeoutMs } from './deadline.js';
import { AsyncLocalStorage } from 'node:async_hooks';
const providerScopes = new AsyncLocalStorage();
/** Own resources across every exit. A nonthrowing cleanup reporter preserves the run's outcome. */
export async function withProviderScope(fn, onDisposeError) {
    const providers = new Set();
    return providerScopes.run(providers, async () => {
        try {
            return await fn();
        }
        finally {
            const cleanup = await Promise.allSettled([...providers].map(async (provider) => provider.dispose?.()));
            const failed = cleanup.filter((entry) => entry.status === 'rejected');
            if (failed.length) {
                const error = new AggregateError(failed.map((entry) => entry.reason), 'Provider resource cleanup failed');
                if (onDisposeError)
                    onDisposeError(error);
                else
                    throw error;
            }
        }
    });
}
/**
 * Per-instance reasoning_effort diagnostics, frozen at construction
 * (= run preparation). The snapshot for a run is the set of records for
 * its participants; reporting surfaces read them from here (spec §2/§5).
 */
const effortDiagnostics = new WeakMap();
export function getEffortDiagnostic(provider) {
    return effortDiagnostics.get(provider);
}
function gatewayAuthLabel(auth) {
    return auth.state === 'invalid' ? `invalid (${auth.reason})` : auth.state;
}
/**
 * Gateway auth that is neither configured nor an explicit no-auth
 * declaration. The participant is real and tool-free, but it must not
 * send: chat fails closed, and availability is no_auth — the same
 * shape as an empty API key on the other API transports.
 */
function inadmissibleResponsesProvider(id, model, detail) {
    const status = { available: false, reason: 'no_auth', detail };
    return {
        name: id,
        transport: 'openai-responses',
        model,
        toolPolicy: 'disabled',
        async chat() {
            throwIfAborted();
            throw new Error(detail);
        },
        async checkAvailability(options) {
            throwIfAborted(currentSignal(options?.signal));
            return status;
        },
    };
}
function inadmissibleGeminiProvider(id, model, detail) {
    const status = { available: false, reason: 'no_auth', detail };
    return {
        name: id,
        transport: 'gemini-generate',
        model,
        toolPolicy: 'disabled',
        async chat() {
            throwIfAborted();
            throw new Error(detail);
        },
        async checkAvailability(options) {
            throwIfAborted(currentSignal(options?.signal));
            return status;
        },
    };
}
function inadmissibleGatewayProvider(id, model, detail) {
    const status = { available: false, reason: 'no_auth', detail };
    return {
        name: id,
        transport: 'gateway',
        model,
        toolPolicy: 'disabled',
        async chat() {
            throwIfAborted();
            throw new Error(detail);
        },
        async checkAvailability(options) {
            throwIfAborted(currentSignal(options?.signal));
            return status;
        },
    };
}
/**
 * Runtime resolution boundary (spec §2): EVERY provider construction
 * resolves the participant's reasoning_effort here — against the FINAL
 * model the transport will actually use (factory defaults applied
 * first) and the ORIGINAL configured value (`requestedEffort`, which
 * the loader sidecar preserves past load-time stripping). The resolved
 * effective value is bound immutably at construction; transports
 * without an encoding channel yet simply carry the diagnostic.
 */
export function createProvider(id, cfg, requestedEffort, gatewayCtx) {
    const requested = requestedEffort ?? cfg.reasoning_effort;
    const finalModel = cfg.transport === 'gemini-api' ? (cfg.model ?? 'gemini-3.8-flash')
        : cfg.transport === 'openai-compatible' ? (cfg.model || undefined)
            : cfg.transport === 'mock' ? 'mock'
                : cfg.model;
    const diagnostic = diagnoseReasoningEffort(id, cfg.transport, finalModel ?? null, requested);
    const effective = diagnostic.effective ?? undefined;
    let provider;
    switch (cfg.transport) {
        case 'codex-cli':
            provider = new CodexCliProvider({ name: id, binary: 'codex', binEnvVar: 'CODEX_BIN', model: cfg.model, effectiveReasoningEffort: effective, timeoutMs: resolveCallTimeoutMs(cfg.call_timeout_ms) });
            break;
        case 'claude-code': {
            // The sandbox directories stay on the participant. The proxy is the
            // connection endpoint (UAA-L18). A legacy file is split by the loader
            // before this runs; calling the factory without that connection fails
            // closed instead of reading a proxy field that no longer exists.
            let restrictedRead;
            if (cfg.restricted_read) {
                const name = cfg.connection;
                const conn = name ? gatewayCtx?.connections[name] : undefined;
                if (!conn) {
                    throw new Error(`Participant "${id}": restricted_read requires a connection whose endpoint is the auth proxy.`);
                }
                restrictedRead = {
                    proxyUrl: conn.endpoint,
                    proxyEnvVar: conn.proxy_env_var,
                    homeDir: cfg.restricted_read.home_dir,
                    coverDirs: cfg.restricted_read.cover_dirs,
                    keepDirs: cfg.restricted_read.keep_dirs,
                };
            }
            provider = new ClaudeCodeProvider({
                name: id, binary: 'claude', model: cfg.model, timeoutMs: resolveCallTimeoutMs(cfg.call_timeout_ms),
                restrictedRead,
            });
            break;
        }
        case 'gemini-api':
            provider = new GeminiApiProvider({
                name: id,
                apiKey: cfg.api_key ?? '',
                model: cfg.model ?? 'gemini-3.8-flash',
                baseURL: cfg.base_url,
                effectiveReasoningEffort: effective,
                timeoutMs: resolveCallTimeoutMs(cfg.call_timeout_ms),
            });
            break;
        case 'openai-compatible':
            provider = new OpenAICompatibleProvider({
                name: id,
                apiKey: cfg.api_key ?? '',
                model: cfg.model ?? '',
                baseURL: cfg.base_url,
                effectiveReasoningEffort: effective,
                timeoutMs: resolveCallTimeoutMs(cfg.call_timeout_ms),
            });
            break;
        case 'mock':
            provider = new MockProvider(id);
            break;
        case 'gateway': {
            // Native auth production wiring (S3 round-1 P1-1): a gateway
            // participant resolves a declared connection, never api_key /
            // base_url. Chat wire only; anything else fails loudly here.
            if (!gatewayCtx) {
                throw new Error(`Participant "${id}": transport "gateway" requires a gateway context (connections + auth + credential store). ` +
                    'Build one with buildGatewayContext(config) and pass it to createProvider.');
            }
            const connectionName = cfg.connection;
            if (!connectionName) {
                throw new Error(`Participant "${id}": transport "gateway" requires a "connection" naming a connection in config.connections.`);
            }
            const conn = gatewayCtx.connections[connectionName];
            if (!conn) {
                throw new Error(`Participant "${id}": connection "${connectionName}" is not declared in config.connections.`);
            }
            if (!cfg.model) {
                throw new Error(`Participant "${id}": transport "gateway" requires a "model".`);
            }
            // Store validation failures (mode, symlink, owner, corrupt JSON) are
            // this credential's outage. Returning false takes the no_auth stub
            // below, so resume refuses and keeps the checkpoint instead of
            // aborting the host. Missing connection, missing model, and a
            // non-chat wire still throw after this lookup.
            const credentialExists = (ref) => {
                try {
                    return gatewayCtx.store.load({ store: 'witan', id: ref.id }) !== undefined;
                }
                catch (err) {
                    if (err instanceof AuthError && err.code === 'AUTH_CONFIG_INVALID')
                        return false;
                    throw err;
                }
            };
            const resolved = resolveConnection(connectionName, conn, gatewayCtx.auth, { credentialExists });
            // Missing or invalid auth is this participant's outage, not a
            // broken host. Other API transports report no_auth from
            // checkAvailability instead of throwing out of construction;
            // throwing here escapes resolveParticipants and kills the run.
            if (resolved.auth.state !== 'configured' && resolved.auth.state !== 'no-auth') {
                const detail = `Participant "${id}": connection "${connectionName}" is not admissible (auth state ${gatewayAuthLabel(resolved.auth)}).`;
                provider = inadmissibleGatewayProvider(id, cfg.model, detail);
                break;
            }
            if (resolved.wireProtocol !== 'chat') {
                throw new Error(`Participant "${id}": transport "gateway" supports only the chat wire protocol, got "${resolved.wireProtocol}" for connection "${connectionName}".`);
            }
            const profile = getProfile(resolved.routeProfile);
            const chatRoute = profile.routes.find((r) => r.wireProtocol === 'chat');
            if (!chatRoute) {
                throw new Error(`Participant "${id}": route profile "${resolved.routeProfile}" has no chat route.`);
            }
            let injector;
            if (resolved.auth.state === 'configured') {
                injector = managerToInjector(gatewayCtx.manager, resolved.auth.credentialRef, resolved.auth.scheme, profile.identityHeaders ?? []);
            }
            else {
                // Explicit no-auth: the forwarder still strips caller identity
                // headers; there is simply nothing to inject.
                injector = {
                    acquire: async () => ({ credentialVersion: 'none', apply: () => { } }),
                    afterUnauthorized: async () => { throw new Error('no-auth connection cannot refresh'); },
                };
            }
            const table = compileRoutes(resolved.endpoint, profile);
            const client = createGatewayClient({ table, auth: injector, stripHeaders: profile.identityHeaders ?? [] });
            const checkConnection = async () => {
                const current = resolveConnection(connectionName, conn, gatewayCtx.auth, { credentialExists });
                const verdict = checkConnectionAdmissible(current, (ref) => {
                    const record = gatewayCtx.store.load({ store: 'witan', id: ref.id });
                    if (!record)
                        return undefined;
                    const oauth = record.value !== null && record.value.kind === 'oauth' ? record.value : undefined;
                    return {
                        id: record.credentialVersion,
                        providerProfile: record.providerProfile,
                        state: record.state,
                        credentialVersion: record.credentialVersion,
                        revision: record.revision,
                        expiresAt: oauth?.expiresAt,
                        hasRefreshToken: oauth?.refreshToken !== undefined,
                        lastRefresh: oauth?.lastRefresh,
                        retryAfter: record.retryAfter,
                        reauthReason: record.reauthReason,
                    };
                });
                return verdict.admissible
                    ? { available: true }
                    : { available: false, reason: 'no_auth', detail: verdict.reason };
            };
            provider = new GatewayApiProvider({
                name: id,
                model: cfg.model,
                client,
                endpoint: conn.endpoint,
                incomingPath: chatRoute.incoming.path,
                effectiveReasoningEffort: effective,
                checkConnection,
                timeoutMs: resolveCallTimeoutMs(cfg.call_timeout_ms, conn.call_timeout_ms),
            });
            break;
        }
        case 'openai-responses': {
            if (!gatewayCtx) {
                throw new Error(`Participant "${id}": transport "openai-responses" requires a gateway context (connections + auth + credential store). ` +
                    'Build one with buildGatewayContext(config) and pass it to createProvider.');
            }
            const connectionName = cfg.connection;
            if (!connectionName)
                throw new Error(`Participant "${id}": transport "openai-responses" requires a "connection".`);
            const conn = gatewayCtx.connections[connectionName];
            if (!conn)
                throw new Error(`Participant "${id}": connection "${connectionName}" is not declared in config.connections.`);
            if (!cfg.model)
                throw new Error(`Participant "${id}": transport "openai-responses" requires a "model".`);
            const credentialExists = (ref) => {
                try {
                    return gatewayCtx.store.load({ store: 'witan', id: ref.id }) !== undefined;
                }
                catch (err) {
                    if (err instanceof AuthError && err.code === 'AUTH_CONFIG_INVALID')
                        return false;
                    throw err;
                }
            };
            const resolved = resolveConnection(connectionName, conn, gatewayCtx.auth, { credentialExists });
            if (resolved.auth.state !== 'configured') {
                const detail = `Participant "${id}": connection "${connectionName}" is not admissible (auth state ${gatewayAuthLabel(resolved.auth)}).`;
                provider = inadmissibleResponsesProvider(id, cfg.model, detail);
                break;
            }
            if (resolved.wireProtocol !== 'responses' || resolved.routeProfile !== 'openai-responses-v1') {
                throw new Error(`Participant "${id}": transport "openai-responses" requires wire responses and profile openai-responses-v1.`);
            }
            if (conn.visibility !== 'direct' || conn.capability?.generation !== 'responses') {
                throw new Error(`Participant "${id}": openai-responses requires visibility direct and capability.generation responses.`);
            }
            let origin;
            try {
                origin = new URL(conn.endpoint);
            }
            catch {
                throw new Error(`Participant "${id}": openai-responses endpoint must be https://api.openai.com`);
            }
            if (origin.origin !== 'https://api.openai.com' || origin.username || origin.password || (origin.pathname !== '/' && origin.pathname !== '') || origin.search || origin.hash) {
                throw new Error(`Participant "${id}": openai-responses endpoint must be https://api.openai.com`);
            }
            const profile = getProfile(resolved.routeProfile);
            const route = profile.routes.find((r) => r.incoming.method === 'POST' && r.incoming.path === '/v1/responses' && r.upstream.path === '/v1/responses');
            if (!route || profile.identityHeaders?.includes('chatgpt-account-id')) {
                throw new Error(`Participant "${id}": route profile "${resolved.routeProfile}" is not the official responses route.`);
            }
            const loaded = gatewayCtx.store.load({ store: 'witan', id: resolved.auth.credentialRef.id });
            const kind = loaded?.value?.kind === 'api-key' ? 'api-key' : 'oauth';
            const injector = managerToInjector(gatewayCtx.manager, resolved.auth.credentialRef, resolved.auth.scheme, []);
            const checkConnection = async () => {
                const current = resolveConnection(connectionName, conn, gatewayCtx.auth, { credentialExists });
                const verdict = checkConnectionAdmissible(current, (ref) => {
                    const record = gatewayCtx.store.load({ store: 'witan', id: ref.id });
                    if (!record)
                        return undefined;
                    const oauth = record.value !== null && record.value.kind === 'oauth' ? record.value : undefined;
                    return {
                        id: record.credentialVersion,
                        providerProfile: record.providerProfile,
                        state: record.state,
                        credentialVersion: record.credentialVersion,
                        revision: record.revision,
                        expiresAt: oauth?.expiresAt,
                        hasRefreshToken: oauth?.refreshToken !== undefined,
                        lastRefresh: oauth?.lastRefresh,
                        retryAfter: record.retryAfter,
                        reauthReason: record.reauthReason,
                    };
                });
                return verdict.admissible
                    ? { available: true }
                    : { available: false, reason: 'no_auth', detail: verdict.reason };
            };
            provider = new OpenAIResponsesProvider({
                name: id,
                model: cfg.model,
                auth: injector,
                credentialKind: kind,
                effectiveReasoningEffort: effective,
                checkConnection,
                timeoutMs: resolveCallTimeoutMs(cfg.call_timeout_ms, conn.call_timeout_ms),
            });
            break;
        }
        case 'gemini-generate': {
            if (!gatewayCtx) {
                throw new Error(`Participant "${id}": transport "gemini-generate" requires a gateway context (connections + auth + credential store). ` +
                    'Build one with buildGatewayContext(config) and pass it to createProvider.');
            }
            const connectionName = cfg.connection;
            if (!connectionName)
                throw new Error(`Participant "${id}": transport "gemini-generate" requires a "connection".`);
            const conn = gatewayCtx.connections[connectionName];
            if (!conn)
                throw new Error(`Participant "${id}": connection "${connectionName}" is not declared in config.connections.`);
            if (!cfg.model)
                throw new Error(`Participant "${id}": transport "gemini-generate" requires a "model".`);
            const credentialExists = (ref) => {
                try {
                    return gatewayCtx.store.load({ store: 'witan', id: ref.id }) !== undefined;
                }
                catch (err) {
                    if (err instanceof AuthError && err.code === 'AUTH_CONFIG_INVALID')
                        return false;
                    throw err;
                }
            };
            const resolved = resolveConnection(connectionName, conn, gatewayCtx.auth, { credentialExists });
            if (resolved.auth.state !== 'configured') {
                const detail = `Participant "${id}": connection "${connectionName}" is not admissible (auth state ${gatewayAuthLabel(resolved.auth)}).`;
                provider = inadmissibleGeminiProvider(id, cfg.model, detail);
                break;
            }
            if (resolved.wireProtocol !== 'gemini' || resolved.routeProfile !== 'gemini-generate-content-v1') {
                throw new Error(`Participant "${id}": transport "gemini-generate" requires wire gemini and profile gemini-generate-content-v1.`);
            }
            if (conn.visibility !== 'direct' || conn.capability?.generation !== 'gemini') {
                throw new Error(`Participant "${id}": gemini-generate requires visibility direct and capability.generation gemini.`);
            }
            let origin;
            try {
                origin = new URL(conn.endpoint);
            }
            catch {
                throw new Error(`Participant "${id}": gemini-generate endpoint must be ${GEMINI_ORIGIN}`);
            }
            if (origin.origin !== GEMINI_ORIGIN || origin.username || origin.password || (origin.pathname !== '/' && origin.pathname !== '') || origin.search || origin.hash) {
                throw new Error(`Participant "${id}": gemini-generate endpoint must be ${GEMINI_ORIGIN}`);
            }
            const profile = getProfile(resolved.routeProfile);
            const route = profile.routes.find((r) => r.incoming.method === 'POST' && r.upstream.path === '/v1beta/models/{model}:streamGenerateContent');
            if (!route || profile.routes.some((r) => r.upstream.path.includes('v1internal') || r.upstream.path.includes('aiplatform.googleapis.com'))) {
                throw new Error(`Participant "${id}": route profile "${resolved.routeProfile}" is not the official Gemini stream route.`);
            }
            const loaded = gatewayCtx.store.load({ store: 'witan', id: resolved.auth.credentialRef.id });
            if (!loaded?.value) {
                provider = inadmissibleGeminiProvider(id, cfg.model, `Participant "${id}": credential is missing.`);
                break;
            }
            const kind = loaded.value.kind === 'oauth' ? 'oauth' : 'api-key';
            const injector = managerToInjector(gatewayCtx.manager, resolved.auth.credentialRef, resolved.auth.scheme, profile.identityHeaders ?? []);
            const checkConnection = async () => {
                const current = resolveConnection(connectionName, conn, gatewayCtx.auth, { credentialExists });
                const verdict = checkConnectionAdmissible(current, (ref) => {
                    const record = gatewayCtx.store.load({ store: 'witan', id: ref.id });
                    if (!record)
                        return undefined;
                    const oauth = record.value !== null && record.value.kind === 'oauth' ? record.value : undefined;
                    return {
                        id: record.credentialVersion,
                        providerProfile: record.providerProfile,
                        state: record.state,
                        credentialVersion: record.credentialVersion,
                        revision: record.revision,
                        expiresAt: oauth?.expiresAt,
                        hasRefreshToken: oauth?.refreshToken !== undefined,
                        lastRefresh: oauth?.lastRefresh,
                        retryAfter: record.retryAfter,
                        reauthReason: record.reauthReason,
                    };
                });
                return verdict.admissible
                    ? { available: true }
                    : { available: false, reason: 'no_auth', detail: verdict.reason };
            };
            provider = new GeminiGenerateProvider({
                name: id,
                model: cfg.model,
                auth: injector,
                credentialKind: kind,
                effectiveReasoningEffort: effective,
                checkConnection,
                timeoutMs: resolveCallTimeoutMs(cfg.call_timeout_ms, conn.call_timeout_ms),
            });
            break;
        }
        // Explicitly unsupported: fail loudly instead of silently misrouting (R19).
        case 'anthropic-api':
            throw new Error(`Participant "${id}": transport "anthropic-api" is not implemented. ` +
                `Use transport "openai-compatible" with an Anthropic-compatible endpoint, or wait for native support.`);
        case 'gemini-cli':
            throw new Error(`Participant "${id}": transport "gemini-cli" is not supported (no programmatic free-tier path). ` +
                `Use "gemini-api" with an AI Studio key instead.`);
        default:
            throw new Error(`Unknown transport "${cfg.transport}" for participant "${id}"`);
    }
    effortDiagnostics.set(provider, diagnostic);
    return provider;
}
/**
 * Transports with a reasoning_effort encoding channel (spec §3).
 * A participant on any OTHER transport whose configured value survives
 * resolution (unverified: catalog-external model) cannot be served:
 * witan has no way to send the value, and silently dropping it while
 * reporting it as effective is forbidden (spec §4). Such participants
 * fail explicitly at run preparation, before any generation.
 */
export const EFFORT_ENCODING_CHANNELS = new Set(['codex-cli', 'openai-compatible', 'gemini-api', 'gateway', 'openai-responses', 'gemini-generate']);
/** Build providers for the given ids and check each one's availability. */
export async function resolveParticipants(ids, participants, create = createProvider, options = {}) {
    const signal = currentSignal(options.signal);
    const results = [];
    for (const id of ids) {
        throwIfAborted(signal);
        const cfg = participants[id];
        if (!cfg)
            throw new Error(`Unknown participant "${id}"`);
        // The ORIGINAL configured effort (loader sidecar) feeds runtime
        // resolution, so a load-time-stripped invalid value still reports
        // as requested instead of degrading to unset (spec §2).
        const provider = create(id, cfg, originalReasoningEffort(participants, id));
        providerScopes.getStore()?.add(provider);
        options.onProvider?.(provider);
        let status;
        try {
            const diag = getEffortDiagnostic(provider);
            if (diag && diag.effective !== null && !EFFORT_ENCODING_CHANNELS.has(provider.transport)) {
                status = {
                    available: false,
                    reason: 'no_effort_channel',
                    detail: `transport "${provider.transport}" has no reasoning_effort encoding channel, but participant "${id}" ` +
                        `configured reasoning_effort "${diag.requested}" for model "${diag.model ?? '(default)'}" (catalog state: unverified). ` +
                        `Witan cannot send the value and will not silently drop it; remove reasoning_effort or use a transport with an encoding channel.`,
                };
            }
            else if (options.requireRestrictedRead) {
                const verdict = isAdmissibleProvider(provider, options.evidenceByParticipant?.[id]);
                status = verdict.verified
                    ? await provider.checkAvailability({ signal })
                    : { available: false, reason: verdict.reason, detail: verdict.detail };
            }
            else {
                status = await provider.checkAvailability({ signal });
            }
        }
        catch (err) {
            throwIfAborted(signal);
            status = { available: false, reason: 'error', detail: err.message?.slice(0, 200) };
        }
        results.push({ id, provider, status });
    }
    return results;
}
