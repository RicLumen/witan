import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { poolStateRejection } from './pool-state.js';
import { DEFAULT_CONFIG, DEFAULT_MAX_ROUNDS } from './types.js';
import { validateConsensusV2Config } from '../consensus/types.js';
import { resolveReasoningEffort } from '../models/catalog.js';
import { MAX_CALL_TIMEOUT_MS } from '../providers/deadline.js';
export function defaultConfigPath() {
    return join(homedir(), '.witan', 'config.yaml');
}
/** Expand ${VAR} from environment. Empty string when unset. Exported for testing. */
export function expandEnv(value) {
    if (typeof value === 'string') {
        return value.replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] || '');
    }
    if (Array.isArray(value))
        return value.map(expandEnv);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)]));
    }
    return value;
}
function requireCallTimeout(value, label) {
    if (value === undefined)
        return;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_CALL_TIMEOUT_MS) {
        throw new Error(`${label} must be an integer in [1, ${MAX_CALL_TIMEOUT_MS}], got ${String(value)}`);
    }
}
export function loadConfig(explicitPath) {
    const path = explicitPath ?? defaultConfigPath();
    // An explicitly given path must exist (R14). Only the default path may
    // fall back to built-in defaults.
    if (explicitPath && !existsSync(path)) {
        throw new Error(`Config file not found: ${path}`);
    }
    let raw = {};
    if (existsSync(path)) {
        raw = parse(readFileSync(path, 'utf-8'));
        if (!isObject(raw) || Object.keys(raw).length === 0)
            throw new Error('Config document must be a non-empty mapping');
    }
    // Always expand env, including the built-in default (R13).
    const expanded = expandEnv({ ...structuredClone(DEFAULT_CONFIG), ...raw });
    resolveEfforts(expanded);
    return expanded;
}
/**
 * Sidecar carrying each participant's ORIGINAL reasoning_effort (as
 * configured, before load-time stripping) keyed by the participants
 * record object itself. Runtime resolution (spec §2 merge rule) reads
 * the original from here so an invalid value stripped from the
 * effective config is still reported as requested, never as unset.
 * WeakMap: no fields are added to the config object, so nothing here
 * can leak into a YAML write-back.
 */
const loadEffortRequests = new WeakMap();
/** The participant's reasoning_effort as originally configured, if any. */
export function originalReasoningEffort(participants, id) {
    return loadEffortRequests.get(participants)?.get(id) ?? participants[id]?.reasoning_effort;
}
/**
 * Catalog-check every participant's reasoning_effort at load time.
 * Invalid values warn (stderr) and are removed from the EFFECTIVE config
 * so they can never be passed through silently; the raw file is not
 * rewritten. Unverifiable values (model not in catalog) warn but stay.
 */
function resolveEfforts(config) {
    if (!config.participants || typeof config.participants !== 'object')
        return;
    const originals = new Map();
    for (const [id, p] of Object.entries(config.participants)) {
        if (!p || typeof p !== 'object' || typeof p.reasoning_effort !== 'string')
            continue;
        originals.set(id, p.reasoning_effort);
        const r = resolveReasoningEffort(p.transport, p.model, p.reasoning_effort);
        if (r.state === 'invalid') {
            console.error(`[witan] participant "${id}": ${r.warning}`);
            delete p.reasoning_effort;
        }
        else if (r.state === 'unverified') {
            console.error(`[witan] participant "${id}": ${r.warning}`);
        }
    }
    if (originals.size > 0)
        loadEffortRequests.set(config.participants, originals);
}
/**
 * Validate role assignments and protocol preconditions BEFORE any model
 * call (R15). Throws on error.
 */
export function validateConfig(config) {
    if (!isObject(config))
        throw new Error('Config is empty or invalid');
    if (config.version !== 1)
        throw new Error('Config version must be 1');
    if (!isObject(config.participants))
        throw new Error('participants must be an object');
    const participants = config.participants;
    const ids = Object.keys(participants);
    if (ids.length === 0)
        throw new Error('No participants configured');
    const roles = config.roles;
    if (!isObject(roles))
        throw new Error('Missing or invalid roles section');
    const check = (role, id) => {
        if (typeof id !== 'string' || !id.trim())
            throw new Error(`Role "${role}" must reference a non-empty participant ID`);
        if (!ids.includes(id))
            throw new Error(`Role "${role}" references unknown participant "${id}"`);
    };
    if (!Array.isArray(roles.deliberators) || roles.deliberators.length === 0) {
        throw new Error('At least one deliberator is required');
    }
    // Duplicate deliberator IDs would corrupt per-participant state (R15).
    const dupes = roles.deliberators.filter((d, i) => roles.deliberators.indexOf(d) !== i);
    if (dupes.length > 0)
        throw new Error(`Duplicate deliberator IDs: ${[...new Set(dupes)].join(', ')}`);
    for (const d of roles.deliberators)
        check('deliberators', d);
    check('decider', roles.decider);
    check('summarizer', roles.summarizer);
    check('verifier', roles.verifier);
    // Rounds: bounded positive integer.
    if (config.deliberation !== undefined && !isObject(config.deliberation)) {
        throw new Error('deliberation must be an object');
    }
    const maxRounds = config.deliberation?.max_rounds === undefined ? DEFAULT_MAX_ROUNDS : config.deliberation.max_rounds;
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 10) {
        throw new Error(`deliberation.max_rounds must be an integer 1..10, got ${maxRounds}`);
    }
    // Consensus v2 section: range-checked when present (defaults fill the rest).
    if (config.consensus_v2 !== undefined) {
        validateConsensusV2Config(config.consensus_v2);
    }
    // Connections + auth declarations (S3): shape validation only. Profile
    // existence, wire-protocol agreement, scheme support and credential
    // existence resolve in src/connections/auth-resolver.ts.
    if (config.connections !== undefined) {
        if (!isObject(config.connections))
            throw new Error('connections must be an object');
        for (const [name, c] of Object.entries(config.connections)) {
            if (!name.trim() || !isObject(c))
                throw new Error(`Connection "${name}": must be an object with a non-empty name`);
            if (typeof c.endpoint !== 'string' || !c.endpoint.trim())
                throw new Error(`Connection "${name}": endpoint must be a non-empty string`);
            let url;
            try {
                url = new URL(c.endpoint);
            }
            catch {
                throw new Error(`Connection "${name}": endpoint must be a URL`);
            }
            if ((url.protocol !== 'http:' && url.protocol !== 'https:') || (url.pathname !== '/' && url.pathname !== '')) {
                throw new Error(`Connection "${name}": endpoint must be an http(s) origin without a path`);
            }
            if (typeof c.wire_protocol !== 'string' || !c.wire_protocol.trim())
                throw new Error(`Connection "${name}": wire_protocol must be a non-empty string`);
            if (typeof c.route_profile !== 'string' || !c.route_profile.trim())
                throw new Error(`Connection "${name}": route_profile must be a non-empty string`);
            if (c.auth_ref !== undefined && (typeof c.auth_ref !== 'string' || !c.auth_ref.trim())) {
                throw new Error(`Connection "${name}": auth_ref must be a non-empty string`);
            }
            requireCallTimeout(c.call_timeout_ms, `Connection "${name}": call_timeout_ms`);
        }
    }
    if (config.auth !== undefined) {
        if (!isObject(config.auth))
            throw new Error('auth must be an object');
        for (const [name, a] of Object.entries(config.auth)) {
            if (!name.trim() || !isObject(a))
                throw new Error(`Auth "${name}": must be an object with a non-empty name`);
            if (a.mode !== 'none' && a.mode !== 'credential' && a.mode !== 'unknown')
                throw new Error(`Auth "${name}": mode must be 'none', 'credential' or 'unknown'`);
            if (a.mode === 'none' || a.mode === 'unknown') {
                if (a.scheme !== undefined || a.credential_ref !== undefined) {
                    throw new Error(`Auth "${name}": mode '${a.mode}' carries no scheme or credential_ref`);
                }
            }
            else {
                if (typeof a.scheme !== 'string' || !a.scheme.trim())
                    throw new Error(`Auth "${name}": credential mode requires a scheme`);
                if (!isObject(a.credential_ref))
                    throw new Error(`Auth "${name}": credential mode requires a credential_ref`);
                if (a.credential_ref.store !== 'witan')
                    throw new Error(`Auth "${name}": credential_ref.store must be 'witan'`);
                if (typeof a.credential_ref.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(a.credential_ref.id)) {
                    throw new Error(`Auth "${name}": credential_ref.id has an unsafe shape`);
                }
            }
        }
    }
    // Quota hints must be sane numbers when present.
    for (const [id, p] of Object.entries(participants)) {
        if (!id.trim() || !isObject(p))
            throw new Error(`Participant "${id}": must be an object with a non-empty ID`);
        if (p.quota !== undefined) {
            if (!isObject(p.quota))
                throw new Error(`Participant "${id}": quota must be an object`);
            for (const k of ['rpm', 'rpd']) {
                const v = p.quota[k];
                if (v !== undefined && (!Number.isFinite(v) || v <= 0)) {
                    throw new Error(`Participant "${id}": quota.${k} must be a positive number, got ${v}`);
                }
            }
            const q = p.quota;
            if (q.billing_type !== undefined && q.billing_type !== 'api' && q.billing_type !== 'subscription') {
                throw new Error(`Participant "${id}": quota.billing_type must be 'api' or 'subscription', got ${String(q.billing_type)}`);
            }
            // UAA-L08: `verified` is not a loadable state until evidence binding
            // (source, connection and route version, one-shot vs sticky route,
            // revoke rules) exists. Reject it by name so a config cannot be
            // read as attribution already checked.
            if (q.pool_state !== undefined && q.pool_state !== 'declared' && q.pool_state !== 'unknown') {
                throw new Error(`Participant "${id}": ${poolStateRejection(q.pool_state)}`);
            }
            for (const k of ['window', 'remaining_unit']) {
                if (q[k] !== undefined && (typeof q[k] !== 'string' || !q[k].trim())) {
                    throw new Error(`Participant "${id}": quota.${k} must be a non-empty string`);
                }
            }
            for (const k of ['reset_at', 'remaining_observed_at']) {
                if (q[k] !== undefined && (typeof q[k] !== 'string' || Number.isNaN(Date.parse(q[k])))) {
                    throw new Error(`Participant "${id}": quota.${k} must be an ISO 8601 date string, got ${String(q[k])}`);
                }
            }
            if (q.remaining !== undefined && (typeof q.remaining !== 'number' || !Number.isFinite(q.remaining) || q.remaining < 0)) {
                throw new Error(`Participant "${id}": quota.remaining must be a finite number >= 0, got ${String(q.remaining)}`);
            }
            if (q.remaining_source !== undefined && q.remaining_source !== 'manual' && q.remaining_source !== 'gateway' && q.remaining_source !== 'upstream' && q.remaining_source !== 'unknown') {
                throw new Error(`Participant "${id}": quota.remaining_source must be 'manual', 'gateway', 'upstream' or 'unknown', got ${String(q.remaining_source)}`);
            }
            if (q.max_concurrency !== undefined && (!Number.isInteger(q.max_concurrency) || q.max_concurrency <= 0)) {
                throw new Error(`Participant "${id}": quota.max_concurrency must be a positive integer, got ${String(q.max_concurrency)}`);
            }
        }
        if (!['codex-cli', 'claude-code', 'gemini-api', 'openai-compatible', 'mock', 'gateway'].includes(p.transport)) {
            throw new Error(`Participant "${id}": unsupported transport "${p.transport}"`);
        }
        for (const field of ['model', 'base_url', 'api_key', 'system_prompt', 'quota_group', 'reasoning_effort', 'connection']) {
            if (p[field] !== undefined && typeof p[field] !== 'string') {
                throw new Error(`Participant "${id}": ${field} must be a string`);
            }
        }
        if (p.connection !== undefined && !p.connection.trim())
            throw new Error(`Participant "${id}": connection must be non-empty`);
        if (p.free_tier !== undefined && typeof p.free_tier !== 'boolean') {
            throw new Error(`Participant "${id}": free_tier must be a boolean`);
        }
        if (p.receipt_source !== undefined && p.receipt_source !== 'direct' && p.receipt_source !== 'gateway' && p.receipt_source !== 'unknown') {
            throw new Error(`Participant "${id}": receipt_source must be 'direct', 'gateway' or 'unknown', got ${String(p.receipt_source)}`);
        }
        requireCallTimeout(p.call_timeout_ms, `Participant "${id}": call_timeout_ms`);
        if (p.quota_group !== undefined && !p.quota_group.trim())
            throw new Error(`Participant "${id}": quota_group must be non-empty`);
        if (p.restricted_read !== undefined) {
            const r = p.restricted_read;
            if (!isObject(r))
                throw new Error(`Participant "${id}": restricted_read must be an object`);
            if (typeof r.proxy_url !== 'string' || !r.proxy_url.trim()) {
                throw new Error(`Participant "${id}": restricted_read.proxy_url must be a non-empty string`);
            }
            for (const field of ['proxy_env_var', 'home_dir']) {
                if (r[field] !== undefined && typeof r[field] !== 'string') {
                    throw new Error(`Participant "${id}": restricted_read.${field} must be a string`);
                }
            }
            if (r.cover_dirs !== undefined) {
                if (!Array.isArray(r.cover_dirs) || r.cover_dirs.some((d) => typeof d !== 'string' || !d.trim())) {
                    throw new Error(`Participant "${id}": restricted_read.cover_dirs must be an array of non-empty strings`);
                }
            }
            if (r.keep_dirs !== undefined) {
                if (!Array.isArray(r.keep_dirs) || r.keep_dirs.some((d) => typeof d !== 'string' || !d.trim())) {
                    throw new Error(`Participant "${id}": restricted_read.keep_dirs must be an array of non-empty strings`);
                }
            }
            // Only claude-code reads this field. A CLI transport with local file
            // access (codex-cli) must fail closed: S7 probes found no verified
            // read-confinement recipe for it (the tested read-only recipe leaves
            // reads unconstrained, and its write control produced no execution
            // evidence; see docs/verification/codex-cli-restricted-read-probes.md),
            // so warn-and-ignore would run an explicitly confinement-requesting
            // participant unconfined. API transports have no local process, so
            // the field is vacuous there and a warning suffices.
            if (p.transport === 'codex-cli') {
                throw new Error(`Participant "${id}": restricted_read is not supported for the codex-cli transport: no verified read-confinement recipe exists (see docs/verification/codex-cli-restricted-read-probes.md)`);
            }
            if (p.transport !== 'claude-code') {
                console.error(`[witan] participant "${id}": restricted_read only takes effect for the claude-code transport, ignored here`);
            }
        }
    }
    // Same quota_group = one pool: pool-descriptive fields must agree across
    // its participants. Observed remaining is excluded: observations arrive at
    // different times and are reconciled by the ledger, not the config.
    // Comparison is per group + field against the FIRST declared value:
    // comparing only against the first participant misses conflicts between
    // later declarers (round-2 P1), while a participant with quota {} (or
    // no pool fields) must not conflict with a declaring alias, just as a
    // participant with no quota at all does not.
    const poolFields = ['billing_type', 'pool_state', 'window', 'reset_at', 'max_concurrency'];
    const poolFirst = new Map();
    for (const [id, p] of Object.entries(participants)) {
        if (p.quota_group === undefined || p.quota === undefined || !isObject(p.quota))
            continue;
        const quota = p.quota;
        let fields = poolFirst.get(p.quota_group);
        if (fields === undefined) {
            fields = new Map();
            poolFirst.set(p.quota_group, fields);
        }
        for (const k of poolFields) {
            if (quota[k] === undefined)
                continue;
            const prev = fields.get(k);
            if (prev === undefined) {
                fields.set(k, { id, value: quota[k] });
                continue;
            }
            if (prev.value !== quota[k]) {
                throw new Error(`Participants "${prev.id}" and "${id}" share quota_group "${p.quota_group}" but disagree on quota.${k}`);
            }
        }
    }
}
function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
