/**
 * Stable auth error codes (S3 consult verdict, Q3 failure taxonomy).
 *
 * Messages must never carry secrets: no token, no credential value, no
 * refresh response body, no request auth header. Codes are the contract;
 * human text stays generic.
 */
export type AuthErrorCode =
  | 'AUTH_BUSY'
  | 'AUTH_LOCK_LOST'
  | 'AUTH_STORAGE_FAILED'
  | 'AUTH_RELOGIN_REQUIRED'
  | 'AUTH_REFRESH_UNCERTAIN'
  | 'AUTH_TEMPORARY'
  | 'AUTH_CONFIG_INVALID'
  | 'UPSTREAM_AUTH_REJECTED'
  | 'REQUEST_CANCELLED'
  | 'CREDENTIAL_NOT_FOUND';

export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'AuthError';
    this.code = code;
  }
}
