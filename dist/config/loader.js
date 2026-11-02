import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { poolStateRejection, QUOTA_POOL_AGREEMENT_FIELDS } from './pool-state.js';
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
function validateQuotaObject(owner, quota, field) {
    if (field === 'quota_pool' && (quota.rpm !== undefined || quota.rpd !== undefined)) {
        throw new Error(`${owner}: quota_pool does not carry rpm/rpd; those stay on the participant`);
    }
    if (field === 'quota') {
        for (const k of ['rpm', 'rpd']) {
            const v = quota[k];
            if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) {
                throw new Error(`${owner}: quota.${k} must be a positive number, got ${v}`);
            }
        }
    }
    if (quota.billing_type !== undefined && quota.billing_type !== 'api' && quota.billing_type !== 'subscription') {
        throw new Error(`${owner}: ${field}.billing_type must be 'api' or 'subscription', got ${String(quota.billing_type)}`);
    }
    if (quota.pool_state !== undefined && quota.pool_state !== 'declared' && quota.pool_state !== 'unknown') {
        throw new Error(`${owner}: ${poolStateRejection(quota.pool_state, `${field}.pool_state`)}`);
    }
    for (const k of ['window', 'remaining_unit']) {
        if (quota[k] !== undefined && (typeof quota[k] !== 'string' || !quota[k].trim())) {
            throw new Error(`${owner}: ${field}.${k} must be a non-empty string`);
        }
    }
    for (const k of ['reset_at', 'remaining_observed_at']) {
        if (quota[k] !== undefined && (typeof quota[k] !== 'string' || Number.isNaN(Date.parse(quota[k])))) {
            throw new Error(`${owner}: ${field}.${k} must be an ISO 8601 date string, got ${String(quota[k])}`);
        }
    }
    if (quota.remaining !== undefined && (typeof quota.remaining !== 'number' || !Number.isFinite(quota.remaining) || quota.remaining < 0)) {
        throw new Error(`${owner}: ${field}.remaining must be a finite number >= 0, got ${String(quota.remaining)}`);
    }
    if (quota.remaining_source !== undefined && quota.remaining_source !== 'manual' && quota.remaining_source !== 'gateway' && quota.remaining_source !== 'upstream' && quota.remaining_source !== 'unknown') {
        throw new Error(`${owner}: ${field}.remaining_source must be 'manual', 'gateway', 'upstream' or 'unknown', got ${String(quota.remaining_source)}`);
    }
    if (quota.max_concurrency !== undefined && (!Number.isInteger(quota.max_concurrency) || quota.max_concurrency <= 0)) {
        throw new Error(`${owner}: ${field}.max_concurrency must be a positive integer, got ${String(quota.max_concurrency)}`);
    }
}
/** Why a proxy URL cannot be stored as a connection endpoint. Undefined when it can. */
function proxyOriginProblem(endpoint) {
    let url;
    try {
        url = new URL(endpoint);
    }
    catch {
        return 'must be a URL';
    }
    if (url.username || url.password)
        return 'must not carry credentials';
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || (url.pathname !== '/' && url.pathname !== '')) {
        return 'must be an http(s) origin without a path';
    }
    return undefined;
}
/**
 * Legacy claude-code files put the auth proxy inside restricted_read.
 * Move it onto a connection and leave only sandbox directories.
 * Other transports keep the warning / codex-cli refusal and do not
 * gain a connection. Idempotent: a second pass sees no proxy fields.
 */
function splitRestrictedRead(config) {
    if (!isObject(config.participants))
        return;
    for (const [id, p] of Object.entries(config.participants)) {
        if (!isObject(p) || p.restricted_read === undefined)
            continue;
        const r = p.restricted_read;
        if (!isObject(r))
            throw new Error(`Participant "${id}": restricted_read must be an object`);
        if (r.home_dir !== undefined && typeof r.home_dir !== 'string') {
            throw new Error(`Participant "${id}": restricted_read.home_dir must be a string`);
        }
        for (const field of ['cover_dirs', 'keep_dirs']) {
            const value = r[field];
            if (value !== undefined && (!Array.isArray(value) || value.some((d) => typeof d !== 'string' || !d.trim()))) {
                throw new Error(`Participant "${id}": restricted_read.${field} must be an array of non-empty strings`);
            }
        }
        const hasProxy = r.proxy_url !== undefined || r.proxy_env_var !== undefined;
        if (hasProxy) {
            if (typeof r.proxy_url !== 'string' || !r.proxy_url.trim()) {
                throw new Error(`Participant "${id}": restricted_read.proxy_url must be a non-empty string`);
            }
            if (r.proxy_env_var !== undefined && typeof r.proxy_env_var !== 'string') {
                throw new Error(`Participant "${id}": restricted_read.proxy_env_var must be a string`);
            }
            const problem = proxyOriginProblem(r.proxy_url);
            if (problem)
                throw new Error(`Participant "${id}": restricted_read.proxy_url ${problem}`);
        }
        if (p.transport === 'codex-cli') {
            throw new Error(`Participant "${id}": restricted_read is not supported for the codex-cli transport: no verified read-confinement recipe exists (see docs/verification/codex-cli-restricted-read-probes.md)`);
        }
        if (p.transport !== 'claude-code') {
            console.error(`[witan] participant "${id}": restricted_read only takes effect for the claude-code transport, ignored here`);
            delete r.proxy_url;
            delete r.proxy_env_var;
            continue;
        }
        if (hasProxy) {
            adoptProxy(config, id, p, r.proxy_url, typeof r.proxy_env_var === 'string' && r.proxy_env_var.trim() ? r.proxy_env_var : undefined);
            delete r.proxy_url;
            delete r.proxy_env_var;
            continue;
        }
        if (typeof p.connection !== 'string' || !p.connection.trim()) {
            throw new Error(`Participant "${id}": restricted_read requires a connection whose endpoint is the auth proxy`);
        }
        if (!isObject(config.connections) || !isObject(config.connections[p.connection])) {
            throw new Error(`Participant "${id}": connection "${p.connection}" is not declared`);
        }
    }
}
function adoptProxy(config, id, participant, proxyUrl, proxyEnv) {
    const name = typeof participant.connection === 'string' && participant.connection.trim() ? participant.connection : `proxy-${id}`;
    participant.connection = name;
    if (config.connections === undefined)
        config.connections = {};
    else if (!isObject(config.connections))
        throw new Error('connections must be an object');
    const existing = config.connections[name];
    if (existing === undefined) {
        config.connections[name] = {
            endpoint: proxyUrl,
            wire_protocol: 'anthropic',
            route_profile: 'anthropic-messages-v1',
            auth_ref: name,
            visibility: 'gateway',
            capability: { generation: 'none', tools: 'none' },
            quota_pool: { pool_state: 'unknown' },
            ...(proxyEnv ? { proxy_env_var: proxyEnv } : {}),
        };
        if (config.auth === undefined)
            config.auth = {};
        else if (!isObject(config.auth))
            throw new Error('auth must be an object');
        const auth = config.auth[name];
        if (auth === undefined)
            config.auth[name] = { mode: 'none' };
        else if (auth.mode !== 'none' || auth.scheme !== undefined || auth.credential_ref !== undefined) {
            throw new Error(`Participant "${id}": auth "${name}" already exists and is not explicit mode none; refusing to attach the restricted_read proxy`);
        }
        return;
    }
    if (!isObject(existing))
        throw new Error(`Connection "${name}": must be an object with a non-empty name`);
    if (existing.endpoint !== proxyUrl) {
        throw new Error(`Participant "${id}": restricted_read.proxy_url does not match connection "${name}" endpoint`);
    }
    if (proxyEnv) {
        if (existing.proxy_env_var !== undefined && existing.proxy_env_var !== proxyEnv) {
            throw new Error(`Participant "${id}": restricted_read.proxy_env_var does not match connection "${name}"`);
        }
        existing.proxy_env_var ??= proxyEnv;
    }
}
function fillConnectionShape(name, c) {
    if (c.visibility === undefined)
        c.visibility = 'gateway';
    if (c.visibility !== 'direct' && c.visibility !== 'gateway') {
        throw new Error(`Connection "${name}": visibility must be 'direct' or 'gateway', got ${String(c.visibility)}`);
    }
    if (c.capability === undefined) {
        c.capability = {
            generation: c.wire_protocol === 'chat' ? 'chat' : 'none',
            tools: 'none',
        };
    }
    if (!isObject(c.capability))
        throw new Error(`Connection "${name}": capability must be an object`);
    const cap = c.capability;
    if (cap.generation !== 'chat' && cap.generation !== 'none' && cap.generation !== 'responses' && cap.generation !== 'gemini') {
        throw new Error(`Connection "${name}": capability.generation must be 'chat', 'none', 'responses', or 'gemini' (unlisted generation is rejected, UAA-L19), got ${String(cap.generation)}`);
    }
    if (cap.generation === 'chat' && c.wire_protocol !== 'chat') {
        throw new Error(`Connection "${name}": capability.generation chat requires wire_protocol chat (UAA-L19)`);
    }
    if (cap.generation === 'responses') {
        if (c.wire_protocol !== 'responses') {
            throw new Error(`Connection "${name}": capability.generation responses requires wire_protocol responses`);
        }
        if (c.route_profile !== 'openai-responses-v1') {
            throw new Error(`Connection "${name}": capability.generation responses requires route_profile openai-responses-v1`);
        }
        if (c.visibility !== 'direct') {
            throw new Error(`Connection "${name}": capability.generation responses requires visibility direct`);
        }
    }
    if (c.route_profile === 'openai-responses-v1' && cap.generation !== 'responses') {
        throw new Error(`Connection "${name}": route profile openai-responses-v1 requires capability.generation responses`);
    }
    if (cap.generation === 'gemini') {
        if (c.wire_protocol !== 'gemini') {
            throw new Error(`Connection "${name}": capability.generation gemini requires wire_protocol gemini`);
        }
        if (c.route_profile !== 'gemini-generate-content-v1') {
            throw new Error(`Connection "${name}": capability.generation gemini requires route_profile gemini-generate-content-v1`);
        }
        if (c.visibility !== 'direct') {
            throw new Error(`Connection "${name}": capability.generation gemini requires visibility direct`);
        }
    }
    if (c.route_profile === 'gemini-generate-content-v1' && cap.generation !== 'gemini') {
        throw new Error(`Connection "${name}": route profile gemini-generate-content-v1 requires capability.generation gemini`);
    }
    if (cap.tools !== 'none') {
        throw new Error(`Connection "${name}": capability.tools must be 'none', got ${String(cap.tools)}`);
    }
    for (const key of ['models', 'reasoning_efforts']) {
        const list = cap[key];
        if (list === undefined)
            continue;
        if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || !item.trim())) {
            throw new Error(`Connection "${name}": capability.${key} must be an array of non-empty strings`);
        }
    }
    if (c.quota_pool !== undefined) {
        if (!isObject(c.quota_pool))
            throw new Error(`Connection "${name}": quota_pool must be an object`);
        validateQuotaObject(`Connection "${name}"`, c.quota_pool, 'quota_pool');
    }
    if (c.proxy_env_var !== undefined && (typeof c.proxy_env_var !== 'string' || !c.proxy_env_var.trim())) {
        throw new Error(`Connection "${name}": proxy_env_var must be a non-empty string`);
    }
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
    // Legacy restricted_read may still carry a proxy. Split it onto a
    // connection before connection validation so the new object is checked.
    splitRestrictedRead(config);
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
            fillConnectionShape(name, c);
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
            // UAA-L08: `verified` is not a loadable state until evidence binding
            // exists. Reject it by name so a config cannot be read as attribution
            // already checked. The same check covers connection.quota_pool.
            validateQuotaObject(`Participant "${id}"`, p.quota, 'quota');
        }
        if (!['codex-cli', 'claude-code', 'gemini-api', 'openai-compatible', 'mock', 'gateway', 'openai-responses', 'gemini-generate'].includes(p.transport)) {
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
        if (p.transport === 'gateway' && p.connection && isObject(config.connections)) {
            const conn = config.connections[p.connection];
            if (isObject(conn) && conn.visibility === 'direct') {
                throw new Error(`Participant "${id}": gateway connection "${p.connection}" visibility must be gateway; a direct label would contradict the transport receipt source`);
            }
        }
        if (p.transport === 'openai-responses') {
            if (typeof p.connection !== 'string' || !p.connection.trim()) {
                throw new Error(`Participant "${id}": transport "openai-responses" requires a connection`);
            }
            const conn = isObject(config.connections) ? config.connections[p.connection] : undefined;
            if (!isObject(conn))
                throw new Error(`Participant "${id}": connection "${p.connection}" is not declared`);
            if (conn.wire_protocol !== 'responses' || conn.route_profile !== 'openai-responses-v1' || conn.visibility !== 'direct') {
                throw new Error(`Participant "${id}": openai-responses requires wire responses, profile openai-responses-v1, and visibility direct`);
            }
            const generation = isObject(conn.capability) ? conn.capability.generation : undefined;
            if (generation !== 'responses') {
                throw new Error(`Participant "${id}": openai-responses requires capability.generation responses`);
            }
        }
        if (p.transport === 'gemini-generate') {
            if (typeof p.connection !== 'string' || !p.connection.trim()) {
                throw new Error(`Participant "${id}": transport "gemini-generate" requires a connection`);
            }
            const conn = isObject(config.connections) ? config.connections[p.connection] : undefined;
            if (!isObject(conn))
                throw new Error(`Participant "${id}": connection "${p.connection}" is not declared`);
            if (conn.wire_protocol !== 'gemini' || conn.route_profile !== 'gemini-generate-content-v1' || conn.visibility !== 'direct') {
                throw new Error(`Participant "${id}": gemini-generate requires wire gemini, profile gemini-generate-content-v1, and visibility direct`);
            }
            const generation = isObject(conn.capability) ? conn.capability.generation : undefined;
            if (generation !== 'gemini') {
                throw new Error(`Participant "${id}": gemini-generate requires capability.generation gemini`);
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
    for (const [id, p] of Object.entries(participants)) {
        if (!p.connection || !p.quota || !isObject(p.quota) || !isObject(config.connections))
            continue;
        const conn = config.connections[p.connection];
        if (!isObject(conn) || !isObject(conn.quota_pool))
            continue;
        const pool = conn.quota_pool;
        const quota = p.quota;
        for (const k of QUOTA_POOL_AGREEMENT_FIELDS) {
            if (quota[k] !== undefined && pool[k] !== undefined && quota[k] !== pool[k]) {
                throw new Error(`Participant "${id}" and connection "${p.connection}" disagree on ${k}`);
            }
        }
    }
}
function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
