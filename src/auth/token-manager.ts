/**
 * Token manager (S3 consult verdict, Q3/Q4/Q5).
 *
 * Owns the credential lifecycle behind the store's transactions:
 * expiry-window refresh, single-flight refresh transactions, 401
 * recovery, caller cancellation, restart recovery, logout-adjacent
 * tombstoning, and the commit-pending rule (a new token is delivered
 * only after successful persistence; a failed persist keeps the result
 * in memory for a save-only retry and never re-issues the refresh).
 *
 * A lease never exposes a token string: providers and the gateway only
 * get `apply(headers)`. The authentication scheme (which headers the
 * secret lands in) is chosen by the connection, not by the credential.
 */
import { randomUUID } from 'node:crypto';
import { AuthError } from './errors.js';
import type {
  CredentialRecord, CredentialRef, CredentialStorePort, CredentialTransaction, CredentialValue,
} from './types.js';

export type AuthScheme = 'none' | 'bearer' | 'x-api-key' | 'bearer-and-x-api-key';

/** Short-lived injection handle. Not serializable, never persisted. */
export interface AuthLease {
  credentialVersion: string;
  apply(headers: Record<string, string>): void;
}

export interface RefreshResult {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt?: string;
}

/** Profile-specific refresh. Throws AuthError with the Q3 taxonomy. */
export interface TokenRefresher {
  /** Refresh-ahead window for this profile; manager default when absent. */
  readonly refreshAheadMs?: number;
  refresh(record: CredentialRecord, signal: AbortSignal): Promise<RefreshResult>;
}

export interface TokenManagerOptions {
  refreshers?: Map<string, TokenRefresher> | Record<string, TokenRefresher>;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
  /** Default refresh-ahead window. Default 5 minutes. */
  refreshAheadMs?: number;
  /** Independent timeout for an issued refresh. Default 30 seconds. */
  refreshTimeoutMs?: number;
  /** Backoff after a temporary refresh failure. Default 60 seconds. */
  temporaryBackoffMs?: number;
}

interface PendingResult {
  result: RefreshResult;
  baseVersion: string;
}

const DEFAULT_AHEAD_MS = 5 * 60 * 1000;
const DEFAULT_REFRESH_TIMEOUT_MS = 30_000;
const DEFAULT_BACKOFF_MS = 60_000;

function leaseFor(scheme: AuthScheme, secret: string, credentialVersion: string): AuthLease {
  return {
    credentialVersion,
    apply(headers: Record<string, string>): void {
      switch (scheme) {
        case 'bearer':
          headers.authorization = `Bearer ${secret}`;
          break;
        case 'x-api-key':
          headers['x-api-key'] = secret;
          break;
        case 'bearer-and-x-api-key':
          headers.authorization = `Bearer ${secret}`;
          headers['x-api-key'] = secret;
          break;
        default:
          throw new AuthError('AUTH_CONFIG_INVALID', 'no auth scheme selected for lease');
      }
    },
  };
}

export class TokenManager {
  private readonly refreshers: Map<string, TokenRefresher>;
  private readonly now: () => number;
  private readonly defaultAheadMs: number;
  private readonly refreshTimeoutMs: number;
  private readonly backoffMs: number;
  private readonly pending = new Map<string, PendingResult>();
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(
    private readonly store: CredentialStorePort,
    options: TokenManagerOptions = {}
  ) {
    this.refreshers = options.refreshers instanceof Map
      ? options.refreshers
      : new Map(Object.entries(options.refreshers ?? {}));
    this.now = options.now ?? Date.now;
    this.defaultAheadMs = options.refreshAheadMs ?? DEFAULT_AHEAD_MS;
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS;
    this.backoffMs = options.temporaryBackoffMs ?? DEFAULT_BACKOFF_MS;
  }

  /** Wait for detached refresh transactions to settle, up to timeoutMs. */
  async shutdown(timeoutMs = 5000): Promise<void> {
    const deadline = this.now() + timeoutMs;
    while (this.inflight.size > 0 && this.now() < deadline) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  /**
   * Issue a lease for one request. Caller cancellation only abandons the
   * wait: the transaction itself continues (a refresh, once issued, must
   * complete and persist even when every waiter leaves).
   */
  getLease(ref: CredentialRef, scheme: AuthScheme, opts: { signal?: AbortSignal } = {}): Promise<AuthLease> {
    if (opts.signal?.aborted) {
      return Promise.reject(new AuthError('REQUEST_CANCELLED', 'caller cancelled before auth'));
    }
    const task = this.store.withExclusive(ref, (tx) => this.leaseInTx(tx, ref, scheme));
    return this.waitAbortably(task, opts.signal);
  }

  /**
   * Recover from a 401 for one request. A newer credential version wins
   * without spending the old refresh token; the same version forces
   * exactly one refresh. The caller (gateway) enforces the once-per-
   * request replay limit; this method never loops.
   */
  afterUnauthorized(
    ref: CredentialRef,
    rejectedCredentialVersion: string,
    scheme: AuthScheme,
    opts: { signal?: AbortSignal } = {}
  ): Promise<AuthLease> {
    if (opts.signal?.aborted) {
      return Promise.reject(new AuthError('REQUEST_CANCELLED', 'caller cancelled before auth'));
    }
    const task = this.store.withExclusive(ref, (tx) => this.recoverInTx(tx, ref, rejectedCredentialVersion, scheme));
    return this.waitAbortably(task, opts.signal);
  }

  private waitAbortably<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
    this.inflight.add(task);
    task.then(() => { this.inflight.delete(task); }, () => { this.inflight.delete(task); });
    if (!signal) return task;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(new AuthError('REQUEST_CANCELLED', 'caller cancelled while waiting for auth'));
      };
      const cleanup = (): void => { signal.removeEventListener('abort', onAbort); };
      signal.addEventListener('abort', onAbort, { once: true });
      task.then((v) => { cleanup(); resolve(v); }, (e) => { cleanup(); reject(e); });
    });
  }

  /** Persist a remembered refresh result, or drop it if superseded. */
  private async reconcilePending(tx: CredentialTransaction, ref: CredentialRef): Promise<void> {
    const pending = this.pending.get(ref.id);
    if (!pending) return;
    const record = tx.record;
    if (record.credentialVersion !== pending.baseVersion) {
      // Another writer already moved the credential; the memory is stale.
      this.pending.delete(ref.id);
      return;
    }
    record.state = 'ready';
    record.refreshAttempt = undefined;
    record.retryAfter = undefined;
    record.reauthReason = undefined;
    record.value = {
      kind: 'oauth',
      accessToken: pending.result.accessToken,
      refreshToken: pending.result.refreshToken ?? (record.value !== null && record.value.kind === 'oauth' ? record.value.refreshToken : undefined),
      idToken: pending.result.idToken ?? (record.value !== null && record.value.kind === 'oauth' ? record.value.idToken : undefined),
      accountId: record.value !== null && record.value.kind === 'oauth' ? record.value.accountId : undefined,
      expiresAt: pending.result.expiresAt ?? (record.value !== null && record.value.kind === 'oauth' ? record.value.expiresAt : undefined),
      lastRefresh: new Date(this.now()).toISOString(),
    };
    record.credentialVersion = randomUUID();
    await tx.commit();
    this.pending.delete(ref.id);
  }

  /**
   * A record stuck in `refreshing` means a previous transaction crashed
   * after persisting its intent: the refresh outcome is unknown, the old
   * refresh token must never be spent again, and the credential needs a
   * fresh login. Tombstone it and refuse.
   */
  private async recoverIfStale(tx: CredentialTransaction): Promise<void> {
    const record = tx.record;
    if (record.state !== 'refreshing') return;
    record.state = 'reauth-required';
    record.reauthReason = 'refresh_outcome_unknown';
    record.refreshAttempt = undefined;
    record.value = null;
    record.credentialVersion = randomUUID();
    await tx.commit();
    throw new AuthError('AUTH_RELOGIN_REQUIRED', 'previous refresh did not complete; re-login required');
  }

  private readyRecord(tx: CredentialTransaction): CredentialRecord & { value: Exclude<CredentialValue, null> } {
    const record = tx.record;
    if (record.state === 'signed-out' || record.state === 'reauth-required') {
      throw new AuthError('AUTH_RELOGIN_REQUIRED', 'credential requires re-login');
    }
    if (record.value === null) {
      throw new AuthError('AUTH_RELOGIN_REQUIRED', 'credential holds no secret');
    }
    return record as CredentialRecord & { value: Exclude<CredentialValue, null> };
  }

  private async leaseInTx(tx: CredentialTransaction, ref: CredentialRef, scheme: AuthScheme): Promise<AuthLease> {
    if (scheme === 'none') throw new AuthError('AUTH_CONFIG_INVALID', 'no-auth connections carry no credential lease');
    await this.reconcilePending(tx, ref);
    await this.recoverIfStale(tx);
    const record = this.readyRecord(tx);
    if (record.value.kind === 'api-key') {
      return leaseFor(scheme, record.value.apiKey, record.credentialVersion);
    }
    const oauth = record.value;
    if (!this.needsRefresh(record, oauth.expiresAt)) {
      return leaseFor(scheme, oauth.accessToken, record.credentialVersion);
    }
    return this.refreshInTx(tx, ref, scheme);
  }

  private async recoverInTx(
    tx: CredentialTransaction, ref: CredentialRef, rejectedVersion: string, scheme: AuthScheme
  ): Promise<AuthLease> {
    if (scheme === 'none') throw new AuthError('AUTH_CONFIG_INVALID', 'no-auth connections carry no credential lease');
    await this.reconcilePending(tx, ref);
    await this.recoverIfStale(tx);
    const record = this.readyRecord(tx);
    if (record.value.kind === 'api-key') {
      if (record.credentialVersion !== rejectedVersion) {
        return leaseFor(scheme, record.value.apiKey, record.credentialVersion);
      }
      throw new AuthError('UPSTREAM_AUTH_REJECTED', 'upstream rejected the api key');
    }
    const value = record.value;
    if (value === null || value.kind !== 'oauth') {
      throw new AuthError('AUTH_CONFIG_INVALID', 'expected oauth credential');
    }
    const oauth = value;
    if (record.credentialVersion !== rejectedVersion && !this.needsRefresh(record, oauth.expiresAt)) {
      // A newer, still-usable credential already exists: use it without
      // spending the old refresh token. An expired newer credential falls
      // through to a normal refresh below.
      return leaseFor(scheme, oauth.accessToken, record.credentialVersion);
    }
    return this.refreshInTx(tx, ref, scheme);
  }

  private needsRefresh(record: CredentialRecord, expiresAt: string | undefined): boolean {
    if (expiresAt === undefined) return false;
    const exp = Date.parse(expiresAt);
    if (Number.isNaN(exp)) return false;
    const refresher = this.refreshers.get(record.providerProfile);
    const ahead = refresher?.refreshAheadMs ?? this.defaultAheadMs;
    return exp - this.now() <= ahead;
  }

  private async refreshInTx(tx: CredentialTransaction, ref: CredentialRef, scheme: AuthScheme): Promise<AuthLease> {
    const record = tx.record;
    if (record.value === null || record.value.kind !== 'oauth') {
      throw new AuthError('AUTH_CONFIG_INVALID', 'only oauth credentials refresh');
    }
    const oauth = record.value;
    if (record.retryAfter !== undefined && Date.parse(record.retryAfter) > this.now()) {
      throw new AuthError('AUTH_TEMPORARY', 'refresh is in backoff');
    }
    if (!oauth.refreshToken) {
      throw new AuthError('AUTH_RELOGIN_REQUIRED', 'oauth credential has no refresh token');
    }
    const refresher = this.refreshers.get(record.providerProfile);
    if (!refresher) {
      throw new AuthError('AUTH_CONFIG_INVALID', 'no refresher for provider profile');
    }
    const baseVersion = record.credentialVersion;
    record.state = 'refreshing';
    record.refreshAttempt = { id: randomUUID(), startedAt: new Date(this.now()).toISOString() };
    try {
      await tx.commit();
    } catch {
      throw new AuthError('AUTH_STORAGE_FAILED', 'refresh intent could not be persisted');
    }
    let result: RefreshResult;
    try {
      // Independent timeout: the caller's cancellation must never abort
      // an issued refresh (a dropped answer burns a rotating token).
      result = await refresher.refresh(record, AbortSignal.timeout(this.refreshTimeoutMs));
    } catch (err) {
      const classified = err instanceof AuthError ? err : new AuthError('AUTH_REFRESH_UNCERTAIN', 'refresh outcome uncertain');
      await this.persistRefreshFailure(tx, classified);
      throw classified;
    }
    if (!result.accessToken) {
      const uncertain = new AuthError('AUTH_REFRESH_UNCERTAIN', 'refresh returned no access token');
      await this.persistRefreshFailure(tx, uncertain);
      throw uncertain;
    }
    record.state = 'ready';
    record.refreshAttempt = undefined;
    record.retryAfter = undefined;
    record.reauthReason = undefined;
    record.value = {
      kind: 'oauth',
      accessToken: result.accessToken,
      refreshToken: result.refreshToken ?? oauth.refreshToken,
      idToken: result.idToken ?? oauth.idToken,
      accountId: oauth.accountId,
      expiresAt: result.expiresAt ?? oauth.expiresAt,
      lastRefresh: new Date(this.now()).toISOString(),
    };
    record.credentialVersion = randomUUID();
    try {
      await tx.commit();
    } catch {
      // New tokens live only in memory: remember them for a save-only
      // retry. Never deliver them, never re-issue the refresh.
      this.pending.set(ref.id, { result, baseVersion });
      throw new AuthError('AUTH_STORAGE_FAILED', 'new credential could not be persisted');
    }
    return leaseFor(scheme, result.accessToken, record.credentialVersion);
  }

  private async persistRefreshFailure(tx: CredentialTransaction, err: AuthError): Promise<void> {
    const record = tx.record;
    switch (err.code) {
      case 'AUTH_RELOGIN_REQUIRED':
        record.state = 'reauth-required';
        record.reauthReason = 'refresh_token_rejected';
        record.refreshAttempt = undefined;
        record.value = null;
        record.credentialVersion = randomUUID();
        break;
      case 'AUTH_REFRESH_UNCERTAIN':
        record.state = 'reauth-required';
        record.reauthReason = 'refresh_outcome_unknown';
        record.refreshAttempt = undefined;
        record.value = null;
        record.credentialVersion = randomUUID();
        break;
      case 'AUTH_TEMPORARY':
        record.state = 'ready';
        record.refreshAttempt = undefined;
        record.retryAfter = new Date(this.now() + this.backoffMs).toISOString();
        break;
      case 'AUTH_CONFIG_INVALID':
        record.state = 'ready';
        record.refreshAttempt = undefined;
        break;
      default:
        // Unknown failure class: fail closed as uncertain.
        record.state = 'reauth-required';
        record.reauthReason = 'refresh_outcome_unknown';
        record.refreshAttempt = undefined;
        record.value = null;
        record.credentialVersion = randomUUID();
        break;
    }
    try {
      await tx.commit();
    } catch {
      // The disk still says `refreshing`, so the next transaction's
      // recovery converts it to reauth-required anyway — the safe outcome.
      throw new AuthError('AUTH_STORAGE_FAILED', 'refresh failure could not be persisted');
    }
  }
}
