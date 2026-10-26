import { type ForwarderOptions } from './forwarder.js';
export interface GatewayProxy {
    url: string;
    close(): Promise<void>;
}
export declare function startGatewayProxy(options: ForwarderOptions): Promise<GatewayProxy>;
