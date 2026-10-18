import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { DEFAULT_CONFIG } from './types.js';
import { validateConsensusV2Config } from '../consensus/types.js';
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
    }
    // Always expand env, including the built-in default (R13).
    const expanded = expandEnv({ ...structuredClone(DEFAULT_CONFIG), ...raw });
    return expanded;
}
/**
 * Validate role assignments and protocol preconditions BEFORE any model
 * call (R15). Throws on error.
 */
export function validateConfig(config) {
    if (!config || typeof config !== 'object')
        throw new Error('Config is empty or invalid');
    const participants = config.participants ?? {};
    const ids = Object.keys(participants);
    if (ids.length === 0)
        throw new Error('No participants configured');
    const roles = config.roles;
    if (!roles)
        throw new Error('Missing roles section');
    const check = (role, id) => {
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
    const maxRounds = config.deliberation?.max_rounds ?? 3;
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 10) {
        throw new Error(`deliberation.max_rounds must be an integer 1..10, got ${maxRounds}`);
    }
    // Consensus v2 section: range-checked when present (defaults fill the rest).
    if (config.consensus_v2 !== undefined) {
        validateConsensusV2Config(config.consensus_v2);
    }
    // Quota hints must be sane numbers when present.
    for (const [id, p] of Object.entries(participants)) {
        if (p.quota) {
            for (const k of ['rpm', 'rpd']) {
                const v = p.quota[k];
                if (v !== undefined && (!Number.isFinite(v) || v <= 0)) {
                    throw new Error(`Participant "${id}": quota.${k} must be a positive number, got ${v}`);
                }
            }
        }
        if (!p.transport || typeof p.transport !== 'string') {
            throw new Error(`Participant "${id}": missing transport`);
        }
    }
}
