/**
 * Source-level config editing for `witan models`.
 *
 * Safety rules (spec, astra R1 P1-4):
 * - Edit the raw YAML document, NEVER the loadConfig() output: that output
 *   has ${ENV_VAR} references expanded, and serializing it would persist
 *   plaintext secrets to disk.
 * - Untouched parts of the document (other participants, comments,
 *   unrelated sections) keep their original representation.
 * - The edited document must pass full validation before anything is
 *   written; writes go through a temp file + atomic rename, so a failure
 *   or cancellation leaves the original file byte-identical.
 */
import { readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs';
import { parse, parseDocument, type Document } from 'yaml';
import { DEFAULT_CONFIG, type ParticipantConfig, type RolesConfig, type WitanConfig } from './types.js';
import { expandEnv, validateConfig, defaultConfigPath } from './loader.js';

export interface RawConfigFile {
  path: string;
  text: string;
  /** Raw parsed YAML (env references NOT expanded). */
  raw: Record<string, unknown>;
}

export function readRawConfig(explicitPath?: string): RawConfigFile {
  const path = explicitPath ?? defaultConfigPath();
  if (!existsSync(path)) throw new Error(`Config file not found: ${path}`);
  const text = readFileSync(path, 'utf-8');
  const raw = parse(text) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Config document must be a non-empty mapping');
  }
  return { path, text, raw: raw as Record<string, unknown> };
}

/** Raw (unexpanded) participant entry of a source, for connection inheritance. */
export function rawParticipant(raw: Record<string, unknown>, id: string): ParticipantConfig | undefined {
  const participants = raw.participants as Record<string, unknown> | undefined;
  const entry = participants?.[id];
  if (!entry || typeof entry !== 'object') return undefined;
  return entry as ParticipantConfig;
}

/**
 * Connection fields a new participant inherits from its source.
 * Credentials are copied as the raw reference (e.g. "${GOOGLE_API_KEY}"),
 * never the expanded value. system_prompt is participant-specific and is
 * deliberately NOT inherited.
 */
export function inheritConnection(source: ParticipantConfig): ParticipantConfig {
  const out: ParticipantConfig = { transport: source.transport };
  if (source.base_url !== undefined) out.base_url = source.base_url;
  if (source.api_key !== undefined) out.api_key = source.api_key;
  if (source.quota !== undefined) out.quota = source.quota;
  if (source.quota_group !== undefined) out.quota_group = source.quota_group;
  if (source.free_tier !== undefined) out.free_tier = source.free_tier;
  return out;
}

/** Apply edits to a parsed document; returns the new document text. */
export function editConfigText(
  text: string,
  edits: { upsertParticipants?: Record<string, ParticipantConfig>; roles?: RolesConfig }
): string {
  const doc: Document = parseDocument(text);
  if (doc.errors.length > 0) throw new Error(`Config YAML parse error: ${doc.errors[0].message}`);
  if (edits.upsertParticipants) {
    for (const [id, entry] of Object.entries(edits.upsertParticipants)) {
      doc.setIn(['participants', id], entry);
    }
  }
  if (edits.roles) {
    doc.setIn(['roles'], edits.roles);
  }
  return doc.toString();
}

/** Parse edited text the way loadConfig would and run full validation. */
export function validateEditedText(text: string): void {
  const raw = parse(text) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Edited config is not a mapping');
  }
  const expanded = expandEnv(structuredClone(raw)) as WitanConfig;
  // loadConfig merges DEFAULT_CONFIG for absent top-level sections; mirror
  // that here so validation judges the same effective config.
  const merged = { ...structuredClone(DEFAULT_CONFIG), ...expanded } as WitanConfig;
  validateConfig(merged);
}

/** Validate-then-atomically-write. On any failure the original is untouched. */
export function writeConfigAtomic(path: string, newText: string): void {
  validateEditedText(newText);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, newText, 'utf-8');
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}
