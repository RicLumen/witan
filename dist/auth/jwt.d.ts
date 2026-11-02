export interface IdTokenClaims {
    sub: string;
    email?: string;
}
export interface IdTokenExpectations {
    issuer: string;
    audience: string;
    nonce: string;
    nowMs: number;
}
/** Verify one compact RS256 JWT. `keys` are public JWK objects. */
export declare function verifyRs256IdToken(token: string, keys: readonly Record<string, unknown>[], expected: IdTokenExpectations): IdTokenClaims;
