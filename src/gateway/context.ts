/**
 * Gateway context construction (S3 production wiring, F5).
 *
 * One context per call, built from the loaded config: the
 * connections + auth declarations, a credential store rooted at
 * ~/.witan/auth (or WITAN_AUTH_DIR), and a token manager with the
 * codex refresher. Returns undefined when the config declares no
 * connections at all, so non-gateway configs are untouched. The MCP
 * JobManager shares the store + manager across jobs (see
 * gatewayCreateProvider's shared cache) while rebinding connections +
 * auth per run; the CLI paths build a fresh pair per deliberate run.
 *
 * The MCP JobManager builds one per run via gatewayCreateProvider
 * (src/gateway/create-provider.ts), so a gateway participant in an
 * MCP job resolves through it exactly like the CLI deliberate paths.
 * A gateway participant with no context still fails loudly at
 * construction in the factory — never a silent fallback.
 */
import { CredentialStore } from '../auth/credential-store.js';
import { resolveAuthDir } from '../auth/commands.js';
import { CodexRefresher } from '../auth/refreshers/codex.js';
import { GeminiOAuthRefresher, GEMINI_OAUTH_PROFILE } from '../auth/refreshers/gemini-oauth.js';
import { SiwcRefresher } from '../auth/refreshers/siwc.js';
import { SIWC_PROFILE } from '../auth/siwc-token.js';
import { TokenManager } from '../auth/token-manager.js';
import type { CredentialStorePort } from '../auth/types.js';
import type { AuthDeclaration, ConnectionConfig, WitanConfig } from '../config/types.js';

export interface GatewayContext {
  connections: Record<string, ConnectionConfig>;
  auth: Record<string, AuthDeclaration>;
  store: CredentialStorePort;
  manager: TokenManager;
}

/** Store + token manager for one auth dir. Does not read connections. */
export function createGatewayLifecycle(): Pick<GatewayContext, 'store' | 'manager'> {
  const store = new CredentialStore(resolveAuthDir());
  const manager = new TokenManager(store, {
    refreshers: {
      codex: new CodexRefresher(),
      [SIWC_PROFILE]: new SiwcRefresher(),
      [GEMINI_OAUTH_PROFILE]: new GeminiOAuthRefresher(),
    },
  });
  return { store, manager };
}

export function buildGatewayContext(config: WitanConfig): GatewayContext | undefined {
  const connections = config.connections;
  if (connections === undefined || Object.keys(connections).length === 0) return undefined;
  return { connections, auth: config.auth ?? {}, ...createGatewayLifecycle() };
}
