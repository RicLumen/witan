/**
 * Built-in, versioned route profiles (S3 consult verdict, Q6).
 *
 * A profile fixes the wire protocol, the exact route table and the
 * supported auth schemes; the connection supplies the fixed endpoint.
 * Protocol, profile and implemented transport must agree — the gateway
 * never translates between Chat, Responses, Anthropic and Gemini.
 */
import type { RouteProfile } from './routes.js';
export declare function getProfile(id: string): RouteProfile;
export declare function listProfiles(): RouteProfile[];
