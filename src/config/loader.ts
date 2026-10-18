import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { DEFAULT_CONFIG, type WitanConfig } from './types.js';

export function defaultConfigPath(): string {
  return join(homedir(), '.witan', 'config.yaml');
}

/** Expand ${VAR} from environment. Empty string when unset. */
function expandEnv(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] || '');
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)]));
  }
  return value;
}

export function loadConfig(path = defaultConfigPath()): WitanConfig {
  if (!existsSync(path)) return structuredClone(DEFAULT_CONFIG);
  const raw = parse(readFileSync(path, 'utf-8'));
  const expanded = expandEnv(raw) as WitanConfig;
  return { ...structuredClone(DEFAULT_CONFIG), ...expanded };
}

/** Validate role assignments reference real participants. Throws on error. */
export function validateConfig(config: WitanConfig): string[] {
  const warnings: string[] = [];
  const ids = new Set(Object.keys(config.participants));
  const check = (role: string, id: string) => {
    if (!ids.has(id)) throw new Error(`Role "${role}" references unknown participant "${id}"`);
  };
  for (const d of config.roles.deliberators) check('deliberators', d);
  check('decider', config.roles.decider);
  check('summarizer', config.roles.summarizer);
  check('verifier', config.roles.verifier);
  if (config.roles.deliberators.length === 0) {
    throw new Error('At least one deliberator is required');
  }
  return warnings;
}
