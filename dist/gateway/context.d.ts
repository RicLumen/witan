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
export declare function createGatewayLifecycle(): Pick<GatewayContext, 'store' | 'manager'>;
export declare function buildGatewayContext(config: WitanConfig): GatewayContext | undefined;
