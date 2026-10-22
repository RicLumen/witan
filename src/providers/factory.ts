/**
 * Provider factory + availability resolution.
 *
 * Graceful degradation: unavailable participants are reported, not fatal —
 * the deliberation core decides whether it can proceed with the remainder.
 */
import type { ParticipantConfig } from '../config/types.js';
import type { AIProvider, ProviderStatus } from './types.js';
import { CodexCliProvider } from './cli/codex.js';
import { ClaudeCodeProvider } from './cli/claude-code.js';
import { GeminiApiProvider } from './api/gemini.js';
import { OpenAICompatibleProvider } from './api/openai-compatible.js';
import { MockProvider } from './mock.js';
import { currentSignal, throwIfAborted } from '../utils/cancellation.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const providerScopes = new AsyncLocalStorage<Set<AIProvider>>();

/** Own resources across every exit. A nonthrowing cleanup reporter preserves the run's outcome. */
export async function withProviderScope<T>(
  fn: () => Promise<T>,
  onDisposeError?: (error: AggregateError) => void,
): Promise<T> {
  const providers = new Set<AIProvider>();
  return providerScopes.run(providers, async () => {
    try { return await fn(); } finally {
      const cleanup = await Promise.allSettled([...providers].map(async (provider) => provider.dispose?.()));
      const failed = cleanup.filter((entry) => entry.status === 'rejected');
      if (failed.length) {
        const error = new AggregateError(failed.map((entry) => entry.reason), 'Provider resource cleanup failed');
        if (onDisposeError) onDisposeError(error);
        else throw error;
      }
    }
  });
}

export function createProvider(id: string, cfg: ParticipantConfig): AIProvider {
  switch (cfg.transport) {
    case 'codex-cli':
      return new CodexCliProvider({ name: id, binary: 'codex', binEnvVar: 'CODEX_BIN', model: cfg.model });
    case 'claude-code':
      return new ClaudeCodeProvider({ name: id, binary: 'claude', model: cfg.model });
    case 'gemini-api':
      return new GeminiApiProvider({
        name: id,
        apiKey: cfg.api_key ?? '',
        model: cfg.model ?? 'gemini-3.8-flash',
        baseURL: cfg.base_url,
      });
    case 'openai-compatible':
      return new OpenAICompatibleProvider({
        name: id,
        apiKey: cfg.api_key ?? '',
        model: cfg.model ?? '',
        baseURL: cfg.base_url,
      });
    case 'mock':
      return new MockProvider(id);
    // Explicitly unsupported: fail loudly instead of silently misrouting (R19).
    case 'anthropic-api':
      throw new Error(
        `Participant "${id}": transport "anthropic-api" is not implemented. ` +
        `Use transport "openai-compatible" with an Anthropic-compatible endpoint, or wait for native support.`
      );
    case 'gemini-cli':
      throw new Error(
        `Participant "${id}": transport "gemini-cli" is not supported (no programmatic free-tier path). ` +
        `Use "gemini-api" with an AI Studio key instead.`
      );
    default:
      throw new Error(`Unknown transport "${cfg.transport}" for participant "${id}"`);
  }
}

export interface ResolvedParticipant {
  id: string;
  provider: AIProvider;
  status: ProviderStatus;
}

/** Build providers for the given ids and check each one's availability. */
export async function resolveParticipants(
  ids: string[],
  participants: Record<string, ParticipantConfig>,
  create: (id: string, cfg: ParticipantConfig) => AIProvider = createProvider,
  options: { signal?: AbortSignal; requireZeroTools?: boolean; onProvider?: (provider: AIProvider) => void } = {}
): Promise<ResolvedParticipant[]> {
  const signal = currentSignal(options.signal);
  const results: ResolvedParticipant[] = [];
  for (const id of ids) {
    throwIfAborted(signal);
    const cfg = participants[id];
    if (!cfg) throw new Error(`Unknown participant "${id}"`);
    const provider = create(id, cfg);
    providerScopes.getStore()?.add(provider);
    options.onProvider?.(provider);
    let status: ProviderStatus;
    try {
      if (options.requireZeroTools && provider.toolPolicy !== 'disabled') {
        status = {
          available: false,
          reason: 'tool_policy',
          detail: `${provider.transport}: deliberation requires verified zero tools and session isolation; toolPolicy=${provider.toolPolicy ?? 'unknown'}. Use a tool-free API transport.`,
        };
      } else {
        status = await provider.checkAvailability({ signal });
      }
    } catch (err) {
      throwIfAborted(signal);
      status = { available: false, reason: 'error', detail: (err as Error).message?.slice(0, 200) };
    }
    results.push({ id, provider, status });
  }
  return results;
}
