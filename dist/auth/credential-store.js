/**
 * Credential store (S3 consult verdict, Q2).
 *
 * One file per credential under `<root>/credentials/<opaque-id>.json`,
 * flock anchors under `<root>/locks/<opaque-id>.lock`. Directories are
 * 0700, records 0600; reads refuse symlinks, non-regular files, wrong
 * owners and wrong modes instead of silently continuing — a
 * loosely-permissioned credential file means the secret may already
 * have leaked, so failing closed is the only honest behavior. The auth
 * directories themselves get the same treatment (round-1 fix P1-8): a
 * symlinked or wrong-mode auth root is refused, never followed or
 * silently chmodded. On win32 the POSIX mode bits are not asserted
 * (Node reports 0o666/0o444, and NTFS ACLs are not checked). Writes go
 * through the durable atomic primitive (temp → fsync → rename → dir
 * fsync).
 *
 * Only the auth module reads full records (`load`). Config, admission
 * and checkpoint layers use `inspect` (metadata, no secrets) and pass
 * `CredentialRef` around; they never see a value.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fsyncDir, posixModeMatches, writeFileAtomicSync } from '../persistence/durable-fs.js';
import { CredentialLockManager } from './credential-lock.js';
import { geminiClientIdAllowed } from './refreshers/gemini-oauth.js';
import { AuthError } from './errors.js';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const STATES = ['ready', 'refreshing', 'reauth-required', 'signed-out'];
function isObj(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function fail(msg) {
    throw new AuthError('AUTH_CONFIG_INVALID', `invalid credential record: ${msg}`);
}
/** Strict shape validation (allowlist). Unknown keys are rejected. */
export function validateCredentialRecord(v) {
    if (!isObj(v))
        fail('record must be an object');
    const allowed = ['schemaVersion', 'revision', 'credentialVersion', 'providerProfile', 'state', 'refreshAttempt', 'retryAfter', 'reauthReason', 'clientId', 'subject', 'value'];
    if (Object.keys(v).some((k) => !allowed.includes(k)))
        fail('unknown field');
    if (v.schemaVersion !== 1)
        fail('schemaVersion must be 1');
    if (typeof v.revision !== 'number' || !Number.isInteger(v.revision) || v.revision < 1)
        fail('revision must be a positive integer');
    if (typeof v.credentialVersion !== 'string' || !v.credentialVersion)
        fail('credentialVersion must be a non-empty string');
    if (typeof v.providerProfile !== 'string' || !v.providerProfile)
        fail('providerProfile must be a non-empty string');
    if (typeof v.state !== 'string' || !STATES.includes(v.state))
        fail('unknown state');
    if (v.refreshAttempt !== undefined) {
        if (!isObj(v.refreshAttempt) || typeof v.refreshAttempt.id !== 'string' || !v.refreshAttempt.id ||
            typeof v.refreshAttempt.startedAt !== 'string' || Number.isNaN(Date.parse(v.refreshAttempt.startedAt)) ||
            Object.keys(v.refreshAttempt).some((k) => k !== 'id' && k !== 'startedAt')) {
            fail('refreshAttempt must be exactly { id, startedAt } with a parseable date');
        }
    }
    if (v.retryAfter !== undefined && (typeof v.retryAfter !== 'string' || Number.isNaN(Date.parse(v.retryAfter)))) {
        fail('retryAfter must be a parseable date string');
    }
    if (v.reauthReason !== undefined && (typeof v.reauthReason !== 'string' || !v.reauthReason)) {
        fail('reauthReason must be a non-empty string');
    }
    if (v.clientId !== undefined && (typeof v.clientId !== 'string' || !/^oaiapp_[A-Za-z0-9_-]+$/.test(v.clientId))) {
        fail('clientId must be an issued oaiapp_ id');
    }
    if (v.subject !== undefined && (typeof v.subject !== 'string' || !v.subject || v.subject.length > 512)) {
        fail('subject must be a non-empty string');
    }
    const value = v.value;
    if (value === null) {
        // Signed-out tombstone or uninitialized record: no secret.
    }
    else if (isObj(value) && value.kind === 'api-key') {
        if (typeof value.apiKey !== 'string' || !value.apiKey)
            fail('api-key value must carry a non-empty apiKey');
        if (Object.keys(value).some((k) => k !== 'kind' && k !== 'apiKey'))
            fail('unknown api-key field');
    }
    else if (isObj(value) && value.kind === 'oauth') {
        if (typeof value.accessToken !== 'string' || !value.accessToken)
            fail('oauth value must carry a non-empty accessToken');
        for (const k of ['refreshToken', 'idToken', 'accountId']) {
            if (value[k] !== undefined && typeof value[k] !== 'string')
                fail(`oauth ${k} must be a string`);
        }
        for (const k of ['expiresAt', 'lastRefresh']) {
            if (value[k] !== undefined && (typeof value[k] !== 'string' || Number.isNaN(Date.parse(value[k])))) {
                fail(`oauth ${k} must be a parseable date string`);
            }
        }
        if (value.scopes !== undefined) {
            if (!Array.isArray(value.scopes) || value.scopes.some((s) => typeof s !== 'string' || !s)) {
                fail('oauth scopes must be an array of non-empty strings');
            }
        }
        if (value.email !== undefined && (typeof value.email !== 'string' || !value.email)) {
            fail('oauth email must be a non-empty string');
        }
        for (const k of ['googleClientId', 'googleClientSecret']) {
            if (value[k] !== undefined && (typeof value[k] !== 'string' || !value[k]))
                fail(`oauth ${k} must be a non-empty string`);
        }
        if (typeof value.googleClientId === 'string' && !geminiClientIdAllowed(value.googleClientId)) {
            fail('oauth googleClientId must be the user\'s own client id');
        }
        if (Object.keys(value).some((k) => !['kind', 'accessToken', 'refreshToken', 'idToken', 'accountId', 'expiresAt', 'lastRefresh', 'scopes', 'email', 'googleClientId', 'googleClientSecret'].includes(k))) {
            fail('unknown oauth field');
        }
    }
    else {
        fail('value must be null, an api-key record, or an oauth record');
    }
    return v;
}
/**
 * Create or strictly validate an auth directory. A directory we create
 * gets 0700; a pre-existing one must already be a real directory owned
 * by the current user at 0700 — symlinks, wrong owners and wrong modes
 * are refused, never followed or silently repaired (a credential parent
 * that is a symlink would defeat the per-file lstat checks). On win32
 * the 0700 check is skipped: stat mode bits are not Unix permissions,
 * and this does not inspect NTFS ACLs.
 *
 * Missing ancestors are created with the same 0700 rule. An ancestor
 * that already exists is left alone (a home directory is not 0700) but
 * must be a real directory: a symlink or non-directory parent is refused
 * rather than followed. `mkdir` of only the leaf fails with ENOENT when
 * `~/.witan` itself is absent.
 */
function strictEnsureDir(dir, platform) {
    let st;
    try {
        st = lstatSync(dir);
    }
    catch (err) {
        if (err.code !== 'ENOENT')
            throw err;
    }
    if (st === undefined) {
        const parent = dirname(dir);
        if (parent !== dir) {
            let parentStat;
            try {
                parentStat = lstatSync(parent);
            }
            catch (err) {
                if (err.code !== 'ENOENT')
                    throw err;
            }
            if (parentStat === undefined) {
                strictEnsureDir(parent, platform);
            }
            else if (parentStat.isSymbolicLink()) {
                throw new AuthError('AUTH_CONFIG_INVALID', 'auth directory parent must not be a symlink');
            }
            else if (!parentStat.isDirectory()) {
                throw new AuthError('AUTH_CONFIG_INVALID', 'auth directory parent must be a directory');
            }
        }
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
        fsyncDir(parent);
        return;
    }
    if (st.isSymbolicLink())
        throw new AuthError('AUTH_CONFIG_INVALID', 'auth directory must not be a symlink');
    if (!st.isDirectory())
        throw new AuthError('AUTH_CONFIG_INVALID', 'auth directory must be a directory');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new AuthError('AUTH_CONFIG_INVALID', 'auth directory must be owned by the current user');
    }
    if (!posixModeMatches(st.mode, 0o700, platform)) {
        throw new AuthError('AUTH_CONFIG_INVALID', 'auth directory must have mode 0700');
    }
}
export class CredentialStore {
    credentialsDir;
    locks;
    platform;
    /**
     * @param rootDir Host-configured absolute auth root (e.g.
     *   ~/.witan/auth). Never derived from participant or model input.
     */
    constructor(rootDir, options = {}) {
        this.platform = options.platform ?? process.platform;
        this.credentialsDir = join(rootDir, 'credentials');
        const locksDir = join(rootDir, 'locks');
        strictEnsureDir(rootDir, this.platform);
        strictEnsureDir(this.credentialsDir, this.platform);
        strictEnsureDir(locksDir, this.platform);
        this.locks = new CredentialLockManager(locksDir, options);
    }
    /**
     * Durability-sync the credentials directory. Used by the token
     * manager's pending reconciliation: a record version that appeared on
     * disk via another writer's rename is deliverable only once this
     * directory's fsync succeeds — a rename whose dir fsync failed is not
     * yet a durable commit, and delivering it would break the
     * "persisted before delivered" rule (round-1 fix P1-2).
     */
    syncCredentialsDir() {
        fsyncDir(this.credentialsDir);
    }
    pathFor(id) {
        if (!ID_RE.test(id))
            throw new AuthError('AUTH_CONFIG_INVALID', 'credential id has an unsafe shape');
        return join(this.credentialsDir, `${id}.json`);
    }
    readValidated(id) {
        const path = this.pathFor(id);
        if (!existsSync(path))
            return undefined;
        const st = lstatSync(path);
        if (st.isSymbolicLink())
            throw new AuthError('AUTH_CONFIG_INVALID', 'credential file must not be a symlink');
        if (!st.isFile())
            throw new AuthError('AUTH_CONFIG_INVALID', 'credential file must be a regular file');
        if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
            throw new AuthError('AUTH_CONFIG_INVALID', 'credential file must be owned by the current user');
        }
        if (!posixModeMatches(st.mode, 0o600, this.platform)) {
            throw new AuthError('AUTH_CONFIG_INVALID', 'credential file must have mode 0600');
        }
        let parsed;
        try {
            parsed = JSON.parse(readFileSync(path, 'utf8'));
        }
        catch {
            throw new AuthError('AUTH_CONFIG_INVALID', 'credential file is not valid JSON');
        }
        return validateCredentialRecord(parsed);
    }
    /** Create a new credential. Returns its ref and stored record. */
    create(providerProfile, value, registration) {
        if (typeof providerProfile !== 'string' || !providerProfile) {
            throw new AuthError('AUTH_CONFIG_INVALID', 'providerProfile must be a non-empty string');
        }
        const id = randomUUID();
        const record = {
            schemaVersion: 1,
            revision: 1,
            credentialVersion: randomUUID(),
            providerProfile,
            state: 'ready',
            ...(registration?.clientId ? { clientId: registration.clientId } : {}),
            ...(registration?.subject ? { subject: registration.subject } : {}),
            value,
        };
        validateCredentialRecord(record);
        writeFileAtomicSync(this.pathFor(id), JSON.stringify(record) + '\n');
        return { ref: { store: 'witan', id }, record };
    }
    /** Auth-module-internal full read. Returns undefined when absent. */
    load(ref) {
        return this.readValidated(ref.id);
    }
    /**
     * List all stored credentials (metadata only). Files that fail to
     * read or validate are reported as broken ids rather than hiding the
     * rest of the listing behind one corrupt file.
     */
    list() {
        const credentials = [];
        const broken = [];
        let names;
        try {
            names = readdirSync(this.credentialsDir);
        }
        catch {
            return { credentials, broken };
        }
        for (const name of names) {
            if (!name.endsWith('.json'))
                continue;
            const id = name.slice(0, -'.json'.length);
            if (!ID_RE.test(id)) {
                broken.push(id);
                continue;
            }
            try {
                credentials.push(this.inspect({ store: 'witan', id }));
            }
            catch {
                broken.push(id);
            }
        }
        return { credentials, broken };
    }
    /** Non-secret metadata for config/admission layers. Throws when absent. */
    inspect(ref) {
        const record = this.readValidated(ref.id);
        if (record === undefined)
            throw new AuthError('CREDENTIAL_NOT_FOUND', 'credential not found');
        const oauth = record.value !== null && record.value.kind === 'oauth' ? record.value : undefined;
        return {
            id: ref.id,
            providerProfile: record.providerProfile,
            state: record.state,
            credentialVersion: record.credentialVersion,
            revision: record.revision,
            expiresAt: oauth?.expiresAt,
            hasRefreshToken: oauth?.refreshToken !== undefined,
            lastRefresh: oauth?.lastRefresh,
            retryAfter: record.retryAfter,
            reauthReason: record.reauthReason,
        };
    }
    /**
     * Run `op` inside the credential's exclusive transaction: the record
     * is re-read under the lock, `op` mutates the copy, and a changed
     * record is validated, revision-bumped and atomically committed. An
     * unchanged record is not rewritten; a throwing `op` writes nothing
     * except what `tx.commit()` already persisted (a refresh intent or a
     * failure tombstone must survive even when `op` then throws).
     * `credentialVersion` is caller-managed: the store bumps only
     * `revision`, so a version change always means the caller changed the
     * secret itself.
     */
    async withExclusive(ref, op) {
        return this.locks.withLock(ref.id, async (lock) => {
            const current = this.readValidated(ref.id);
            if (current === undefined)
                throw new AuthError('CREDENTIAL_NOT_FOUND', 'credential not found');
            let lastCommitted = JSON.stringify(current);
            let committedRevision = current.revision;
            // Commits within one transaction serialize through this chain:
            // concurrent commit() calls must not share one revision bump
            // (round-5 P2: two concurrent commits from revision 2 both
            // wrote revision 3). A failed commit does not break the chain.
            //
            // The snapshot is captured SYNCHRONOUSLY at commit() call time
            // (round-6 fix): deferring the read into the queue let a later
            // mutation merge into an earlier commit, collapsing distinct
            // commits into one (two no-tick commits produced a single
            // revision). Only the revision assignment, the write, and the
            // accounting serialize behind the queue; each queued run works
            // from its own call-time snapshot.
            let commitQueue = Promise.resolve();
            const commitNow = () => {
                const snapshot = JSON.parse(JSON.stringify(tx.record));
                const run = commitQueue.then(async () => {
                    const frozen = validateCredentialRecord(snapshot);
                    // Normalize the store-owned revision BEFORE the no-change
                    // check (round-7 fix): the call-time snapshot carries the
                    // revision from call time, so after an earlier commit in
                    // the same transaction a queued snapshot of IDENTICAL
                    // content still differs from lastCommitted by revision
                    // alone — and would force a phantom write (same content
                    // written twice, revision 2 then 3). The revision is not
                    // caller content; it is assigned here, after the check.
                    // No-change check BEFORE the revision bump: the bump itself
                    // would make every commit look changed and force a spurious
                    // write of unchanged content (round-6 follow-up).
                    frozen.revision = committedRevision;
                    if (JSON.stringify(frozen) === lastCommitted)
                        return;
                    // Fast path: a known-lost lock refuses without an IPC round
                    // trip. The guarantee itself does not depend on this check:
                    // lock.commit() routes the write through the holder process,
                    // so a stale transaction whose holder is dead cannot write
                    // at all, even if this check raced the holder's death.
                    if (lock.isLost()) {
                        throw new AuthError('AUTH_LOCK_LOST', 'credential lock lost before commit; refusing to persist');
                    }
                    frozen.revision = committedRevision + 1;
                    const text = JSON.stringify(frozen);
                    await lock.commit(this.pathFor(ref.id), text + '\n');
                    committedRevision = frozen.revision;
                    lastCommitted = text;
                    // The working copy tracks the persisted revision, so the
                    // final auto-commit compares like with like: without this,
                    // tx.record's stale revision would force a redundant write
                    // after every explicit commit.
                    tx.record.revision = frozen.revision;
                });
                commitQueue = run.catch(() => { });
                return run;
            };
            const tx = {
                record: JSON.parse(lastCommitted),
                commit: async () => { await commitNow(); },
                lockSignal: lock.signal,
            };
            const result = await op(tx);
            await commitNow();
            return result;
        });
    }
}
