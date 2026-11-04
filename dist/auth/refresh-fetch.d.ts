/**
 * Classify a thrown OAuth refresh fetch.
 *
 * Only a failure that proves the request never reached the token server
 * is temporary: the refresh token is unchanged and the credential stays
 * ready. A reset, a timeout, or an abort after the bytes may have left
 * the process is not that proof, and stays uncertain.
 */
import { AuthError } from './errors.js';
export declare function classifyRefreshFetchFailure(err: unknown, message: string): AuthError;
