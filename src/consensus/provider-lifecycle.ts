import { withProviderScope } from '../providers/factory.js';

/**
 * Own all providers resolved by a consensus run, including partial resolution.
 * deliberateV2 wraps its entire body, through its outer catch, in this scope.
 * resolveParticipants registers providers only with the innermost scope, so
 * nesting inside the MCP/CLI scopes does not dispose a provider twice.
 * Record cleanup failures on stderr without replacing a run's result or error.
 */
export async function withConsensusProviders<T>(run: () => Promise<T>): Promise<T> {
  return withProviderScope(run, (error) => console.error(error));
}
