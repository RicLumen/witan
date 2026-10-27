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
  /** Non-secret account identity, when the credential carries one. */
  accountId?: string;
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
  /**
   * How long a config-error refresh failure blocks further refresh
   * attempts for the same credential version (round-1 fix P1-4). This
   * is time-boxed loop suppression, NOT an until-fixed guarantee: the
   * block is in-memory per process and expires after this window, so
   * a later attempt re-sends (and re-blocks on failure) even if the
   * config is still broken. A fixed config takes effect sooner on
   * restart or re-import (new version clears the block).
   * Default 1 hour.
   */
  configBlockMs?: number;
}

interface PendingResult {
  result: RefreshResult;
  baseVersion: string;
}

const DEFAULT_AHEAD_MS = 5 * 60 * 1000;
const DEFAULT_REFRESH_TIMEOUT_MS = 30_000;
const DEFAULT_BACKOFF_MS = 60_000;
const DEFAULT_CONFIG_BLOCK_MS = 3_600_000;

function leaseFor(scheme: AuthScheme, secret: string, credentialVersion: string, accountId?: string): AuthLease {
  return {
    credentialVersion,
    accountId,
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
  private readonly configBlockMs: number;
  private readonly pending = new Map<string, PendingResult>();
  private readonly inflight = new Set<Promise<unknown>>();
  /** `${refId}:${credentialVersion}` → blocked-until (credential time). */
  private readonly configBlocked = new Map<string, number>();
  /** ref.id → last credentialVersion this manager delivered (durability gate). */
  private readonly deliveredVersions = new Map<string, string>();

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
    this.configBlockMs = options.configBlockMs ?? DEFAULT_CONFIG_BLOCK_MS;
  }

  /**
   * Wait for detached refresh transactions to settle, up to timeoutMs
   * of REAL wall-clock time. The injected credential clock must never
   * drive this bound: a fixed test clock made the old loop wait forever
   * (round-1 fix P2). After the bound the caller returns; detached work
   * continues in the background.
   */
  async shutdown(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.inflight.size > 0 && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await Promise.race([
        Promise.allSettled([...this.inflight]),
        new Promise((r) => setTimeout(r, Math.min(50, Math.max(0, remaining)))),
      ]);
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

  /**
   * Deliver a lease only after the credentials directory is synced for
   * a version this manager has not delivered before (round-2 fix:
   * cross-instance durability). Another writer's rename may have landed
   * without its dir fsync; delivering that version without syncing
   * would break "persisted before delivered" for readers that never
   * held the pending result. A failed sync refuses delivery without
   * recording the version, so a later retry syncs again.
   */
  private deliverLease(ref: CredentialRef, scheme: AuthScheme, secret: string, credentialVersion: string, accountId?: string): AuthLease {
    if (this.deliveredVersions.get(ref.id) !== credentialVersion) {
      try {
        this.store.syncCredentialsDir();
      } catch {
        throw new AuthError('AUTH_STORAGE_FAILED', 'credential directory could not be durability-synced before delivery');
      }
      this.deliveredVersions.set(ref.id, credentialVersion);
    }
    return leaseFor(scheme, secret, credentialVersion, accountId);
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

  /**
   * Persist a remembered refresh result, or drop it if superseded.
   * A superseding disk version is deliverable only after a durability
   * sync of the credentials directory: another writer's rename may have
   * landed without its dir fsync, and delivering that version without
   * syncing would break "persisted before delivered" (round-1 fix P1-2).
   * A failed sync keeps the pending result for a later retry.
   */
  private async reconcilePending(tx: CredentialTransaction, ref: CredentialRef): Promise<void> {
    const pending = this.pending.get(ref.id);
    if (!pending) return;
    const record = tx.record;
    if (record.credentialVersion !== pending.baseVersion) {
      // Another writer already moved the credential; the memory is stale
      // — but only once the move itself is durable.
      try {
        this.store.syncCredentialsDir();
      } catch {
        throw new AuthError('AUTH_STORAGE_FAILED', 'credential directory could not be durability-synced');
      }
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
      // No expiry inheritance: an unknown expiry stays unknown (use
      // until 401), never the old token's expiry (round-1 fix P1-5).
      expiresAt: pending.result.expiresAt,
      lastRefresh: new Date(this.now()).toISOString(),
    };
    record.credentialVersion = randomUUID();
    try {
      await tx.commit();
    } catch (err) {
      if (err instanceof AuthError && err.code === 'AUTH_LOCK_LOST') throw err;
      throw new AuthError('AUTH_STORAGE_FAILED', 'remembered refresh result could not be persisted');
    }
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
      return this.deliverLease(ref, scheme, record.value.apiKey, record.credentialVersion);
    }
    const oauth = record.value;
    if (!this.needsRefresh(record, oauth.expiresAt)) {
      return this.deliverLease(ref, scheme, oauth.accessToken, record.credentialVersion, oauth.accountId);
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
        return this.deliverLease(ref, scheme, record.value.apiKey, record.credentialVersion);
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
      return this.deliverLease(ref, scheme, oauth.accessToken, record.credentialVersion, oauth.accountId);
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
    // A config-error failure blocks re-attempts for this version: the
    // fix is a config change (restart or re-import), not another send.
    const blockKey = `${ref.id}:${record.credentialVersion}`;
    const blockedUntil = this.configBlocked.get(blockKey);
    if (blockedUntil !== undefined && blockedUntil > this.now()) {
      throw new AuthError('AUTH_CONFIG_INVALID', 'refresh is blocked after a configuration error');
    }
    if (blockedUntil !== undefined) this.configBlocked.delete(blockKey);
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
    } catch (err) {
      if (err instanceof AuthError && err.code === 'AUTH_LOCK_LOST') throw err;
      throw new AuthError('AUTH_STORAGE_FAILED', 'refresh intent could not be persisted');
    }
    let result: RefreshResult;
    try {
      // Independent timeout: the caller's cancellation must never abort
      // an issued refresh (a dropped answer burns a rotating token).
      // Lock loss DOES abort it (round-3 fix): a refresh sent without
      // exclusion must not persist, and aborting early bounds the
      // damage to the provider's own rotation serialization.
      const refreshSignal = tx.lockSignal !== undefined
        ? AbortSignal.any([AbortSignal.timeout(this.refreshTimeoutMs), tx.lockSignal])
        : AbortSignal.timeout(this.refreshTimeoutMs);
      result = await refresher.refresh(record, refreshSignal);
    } catch (err) {
      const classified = err instanceof AuthError ? err : new AuthError('AUTH_REFRESH_UNCERTAIN', 'refresh outcome uncertain');
      await this.persistRefreshFailure(tx, ref, classified);
      throw classified;
    }
    if (!result.accessToken) {
      const uncertain = new AuthError('AUTH_REFRESH_UNCERTAIN', 'refresh returned no access token');
      await this.persistRefreshFailure(tx, ref, uncertain);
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
      // No expiry inheritance (round-1 fix P1-5): without a new expiry
      // the token is used until a 401 forces a refresh, never treated
      // as expiring at the old token's deadline.
      expiresAt: result.expiresAt,
      lastRefresh: new Date(this.now()).toISOString(),
    };
    record.credentialVersion = randomUUID();
    try {
      await tx.commit();
    } catch (err) {
      // Lock loss is never a storage failure and never leaves a
      // pending result: nothing from a lockless transaction may
      // persist, not even as a save-only retry.
      if (err instanceof AuthError && err.code === 'AUTH_LOCK_LOST') throw err;
      // New tokens live only in memory: remember them for a save-only
      // retry. Never deliver them, never re-issue the refresh.
      this.pending.set(ref.id, { result, baseVersion });
      throw new AuthError('AUTH_STORAGE_FAILED', 'new credential could not be persisted');
    }
    for (const key of [...this.configBlocked.keys()]) {
      if (key.startsWith(`${ref.id}:`)) this.configBlocked.delete(key);
    }
    return this.deliverLease(ref, scheme, result.accessToken, record.credentialVersion, oauth.accountId);
  }

  private async persistRefreshFailure(tx: CredentialTransaction, ref: CredentialRef, err: AuthError): Promise<void> {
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
        // Block re-attempts for this version: a config error is fixed
        // by changing the config, not by re-sending the refresh.
        this.configBlocked.set(`${ref.id}:${record.credentialVersion}`, this.now() + this.configBlockMs);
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
    } catch (err) {
      if (err instanceof AuthError && err.code === 'AUTH_LOCK_LOST') throw err;
      // The disk still says `refreshing`, so the next transaction's
      // recovery converts it to reauth-required anyway — the safe outcome.
      throw new AuthError('AUTH_STORAGE_FAILED', 'refresh failure could not be persisted');
    }
  }
}
