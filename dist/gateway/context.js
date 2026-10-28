/**
 * Gateway context construction (S3 production wiring, F5).
 *
 * One context per process, built from the loaded config: the
 * connections + auth declarations, a credential store rooted at
 * ~/.witan/auth (or WITAN_AUTH_DIR), and a token manager with the
 * codex refresher. Returns undefined when the config declares no
 * connections at all, so non-gateway configs are untouched.
 *
 * The MCP entry does not build one yet — MCP participants still use
 * the default factory (no gateway context), so a gateway participant
 * in an MCP job fails loudly at construction instead of silently
 * falling back. Wiring the MCP server to this helper is follow-up
 * work, tracked in the S3 PR body.
 */
import { CredentialStore } from '../auth/credential-store.js';
import { resolveAuthDir } from '../auth/commands.js';
import { CodexRefresher } from '../auth/refreshers/codex.js';
import { TokenManager } from '../auth/token-manager.js';
export function buildGatewayContext(config) {
    const connections = config.connections;
    if (connections === undefined || Object.keys(connections).length === 0)
        return undefined;
    const store = new CredentialStore(resolveAuthDir());
    const manager = new TokenManager(store, { refreshers: { codex: new CodexRefresher() } });
    return { connections, auth: config.auth ?? {}, store, manager };
}
