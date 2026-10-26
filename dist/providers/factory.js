import { originalReasoningEffort } from '../config/loader.js';
import { diagnoseReasoningEffort } from '../models/catalog.js';
import { isAdmissibleProvider } from '../admission/evidence.js';
import { CodexCliProvider } from './cli/codex.js';
import { ClaudeCodeProvider } from './cli/claude-code.js';
import { GeminiApiProvider } from './api/gemini.js';
import { OpenAICompatibleProvider } from './api/openai-compatible.js';
import { MockProvider } from './mock.js';
import { currentSignal, throwIfAborted } from '../utils/cancellation.js';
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
/**
 * Runtime resolution boundary (spec §2): EVERY provider construction
 * resolves the participant's reasoning_effort here — against the FINAL
 * model the transport will actually use (factory defaults applied
 * first) and the ORIGINAL configured value (`requestedEffort`, which
 * the loader sidecar preserves past load-time stripping). The resolved
 * effective value is bound immutably at construction; transports
 * without an encoding channel yet simply carry the diagnostic.
 */
export function createProvider(id, cfg, requestedEffort) {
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
            provider = new CodexCliProvider({ name: id, binary: 'codex', binEnvVar: 'CODEX_BIN', model: cfg.model, effectiveReasoningEffort: effective });
            break;
        case 'claude-code':
            provider = new ClaudeCodeProvider({
                name: id, binary: 'claude', model: cfg.model,
                restrictedRead: cfg.restricted_read ? {
                    proxyUrl: cfg.restricted_read.proxy_url,
                    proxyEnvVar: cfg.restricted_read.proxy_env_var,
                    homeDir: cfg.restricted_read.home_dir,
                    coverDirs: cfg.restricted_read.cover_dirs,
                    keepDirs: cfg.restricted_read.keep_dirs,
                } : undefined,
            });
            break;
        case 'gemini-api':
            provider = new GeminiApiProvider({
                name: id,
                apiKey: cfg.api_key ?? '',
                model: cfg.model ?? 'gemini-3.8-flash',
                baseURL: cfg.base_url,
                effectiveReasoningEffort: effective,
            });
            break;
        case 'openai-compatible':
            provider = new OpenAICompatibleProvider({
                name: id,
                apiKey: cfg.api_key ?? '',
                model: cfg.model ?? '',
                baseURL: cfg.base_url,
                effectiveReasoningEffort: effective,
            });
            break;
        case 'mock':
            provider = new MockProvider(id);
            break;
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
export const EFFORT_ENCODING_CHANNELS = new Set(['codex-cli', 'openai-compatible', 'gemini-api']);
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
                    : { available: false, reason: verdict.reason ?? 'evidence', detail: verdict.detail };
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
