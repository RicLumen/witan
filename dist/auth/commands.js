/**
 * Auth management commands (S3 consult verdict, Q8).
 *
 * "Login" here means exactly one thing: an externally obtained
 * credential, explicitly handed to witan, validated and written to its
 * own store, with a reference returned. No device-flow UI, no browser
 * automation. Secrets are never printed, never placed on a command line
 * (API keys arrive via stdin), and never appear in command output — only
 * references, types and redacted status.
 *
 * Shared-session prerequisite: witan must hold a session dedicated to
 * it, or the original holder must stop using that session. The importer
 * cannot detect every external user of a session, so it states the
 * prerequisite on every import instead of pretending to enforce it.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { validateCredentialRecord } from './credential-store.js';
import { AuthError } from './errors.js';
export function resolveAuthDir(env = process.env) {
    const dir = env.WITAN_AUTH_DIR;
    if (dir !== undefined && dir.trim() !== '')
        return dir;
    return join(homedir(), '.witan', 'auth');
}
const KNOWN_CLI_DIRS = [join(homedir(), '.codex'), join(homedir(), '.gemini')];
export function sharedSessionNote(sourcePath) {
    const base = 'Shared-session prerequisite: witan must hold a session dedicated to it, or the original holder must stop using that session. Two writers refreshing one OAuth session will burn each other\'s rotating refresh tokens.';
    if (sourcePath !== undefined && KNOWN_CLI_DIRS.some((d) => sourcePath === d || sourcePath.startsWith(d + '/'))) {
        return `Warning: the source looks like a live CLI login directory. ${base}`;
    }
    return base;
}
function isObject(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function parseJsonFile(filePath) {
    let text;
    try {
        text = readFileSync(filePath, 'utf8');
    }
    catch {
        throw new AuthError('AUTH_CONFIG_INVALID', 'cannot read credential file');
    }
    try {
        return JSON.parse(text);
    }
    catch {
        throw new AuthError('AUTH_CONFIG_INVALID', 'credential file is not valid JSON');
    }
}
export function importCredential(store, format, filePath) {
    const raw = parseJsonFile(filePath);
    if (!isObject(raw))
        throw new AuthError('AUTH_CONFIG_INVALID', 'credential file must be a JSON object');
    if (format === 'codex-auth-json') {
        const tokens = raw.tokens;
        if (!isObject(tokens) || typeof tokens.access_token !== 'string' || !tokens.access_token) {
            throw new AuthError('AUTH_CONFIG_INVALID', 'codex auth file has no access_token');
        }
        const value = {
            kind: 'oauth',
            accessToken: tokens.access_token,
        };
        if (typeof tokens.refresh_token === 'string' && tokens.refresh_token)
            value.refreshToken = tokens.refresh_token;
        if (typeof tokens.id_token === 'string' && tokens.id_token)
            value.idToken = tokens.id_token;
        if (typeof tokens.account_id === 'string' && tokens.account_id)
            value.accountId = tokens.account_id;
        if (typeof raw.last_refresh === 'string' && raw.last_refresh)
            value.lastRefresh = raw.last_refresh;
        // No expiry is imported: JWT exp is scheduling info, not identity
        // proof, and decoding it here would overstate what import verifies.
        // The token is used until the upstream rejects it, then refreshed.
        const { ref, record } = store.create('codex', value);
        return { ref, record, note: sharedSessionNote(filePath) };
    }
    if (typeof raw.providerProfile !== 'string' || !raw.providerProfile) {
        throw new AuthError('AUTH_CONFIG_INVALID', 'witan credential file has no providerProfile');
    }
    if (raw.value === undefined || raw.value === null) {
        throw new AuthError('AUTH_CONFIG_INVALID', 'witan credential file has no importable value');
    }
    // Reuse the store's strict record validation for the imported value.
    validateCredentialRecord({
        schemaVersion: 1,
        revision: 1,
        credentialVersion: 'import',
        providerProfile: raw.providerProfile,
        state: 'ready',
        value: raw.value,
    });
    const { ref, record } = store.create(raw.providerProfile, raw.value);
    return { ref, record, note: sharedSessionNote(filePath) };
}
export function addApiKey(store, providerProfile, apiKey) {
    if (typeof providerProfile !== 'string' || !providerProfile) {
        throw new AuthError('AUTH_CONFIG_INVALID', 'providerProfile must be a non-empty string');
    }
    if (typeof apiKey !== 'string' || apiKey.trim() === '') {
        throw new AuthError('AUTH_CONFIG_INVALID', 'api key must be a non-empty string');
    }
    return store.create(providerProfile, { kind: 'api-key', apiKey: apiKey.trim() });
}
export function statusCredential(store, id) {
    return store.inspect({ store: 'witan', id });
}
export function listCredentials(store) {
    return store.list();
}
/**
 * Local logout: waits for any in-flight refresh behind the same lock,
 * then atomically writes a secret-free tombstone with a new version.
 * A later refresh cannot resurrect the session: the version changed,
 * and any remembered pending result is dropped on version mismatch.
 * This is local logout only; remote revocation needs a profile-defined
 * revocation endpoint and is not claimed here.
 */
export async function logoutCredential(store, id) {
    const ref = { store: 'witan', id };
    await store.withExclusive(ref, async (tx) => {
        tx.record.state = 'signed-out';
        tx.record.value = null;
        tx.record.refreshAttempt = undefined;
        tx.record.retryAfter = undefined;
        tx.record.reauthReason = undefined;
        tx.record.credentialVersion = randomUUID();
        await tx.commit();
    });
    return store.inspect(ref);
}
