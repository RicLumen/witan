Reading additional input from stdin...
OpenAI Codex v0.163.0
--------
workdir: /home/hatch/workspace/witan
model: gpt-6-astra
provider: openai
approval: never
sandbox: workspace-write [workdir, /tmp, $TMPDIR]
reasoning effort: medium
reasoning summaries: none
session id: 01a15e57-eb7c-7163-952f-8b17bbdd93f6
--------
user
You are doing round 2 of the implementation review for the 'witan models' feature in the witan repo (branch feature/witan-models-impl). Round 1 findings (3 P1 / 5 P2 / 1 P3) are listed in the latest commit message (git log -1). The fixes are in that commit. Verify each R1 finding is actually closed by reading the new code (src/models/command.ts, src/models/discovery.ts, src/models/catalog.ts, src/config/edit.ts, src/config/loader.ts, src/models/models.test.ts), and check the reworked areas for NEW bugs: the YAML source-range splice editing in src/config/edit.ts (range semantics for block/flow maps and scalars, insertion/removal edge cases), participant-id derivation and collision handling in buildSave, load-time effort resolution in loader.ts, and the exit-code rule. Tests: 310 pass, tsc clean. Output: per-finding verdict (closed / not closed) plus any new findings prioritized P1/P2/P3 with concrete fixes, terse. Do not modify any files.
warning: Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime.
codex
I’ll read the R1 findings and fixes, then check the reworked areas for regressions without modifying files.
exec
/bin/bash -lc 'cat /home/hatch/.codex/plugins/cache/openai-curated-remote/cloud-environment/0.1.2/skills/runtime/SKILL.md' in /home/hatch/workspace/witan
 succeeded in 12ms:
---
name: cloud-environment-runtime
description: Read at the start of work in a managed cloud environment. Inspect network policy and configured credentials; build and run Docker containers with the session proxy and CA trust; use Tailscale VPN access, configure TCP forwarding, and diagnose access failures.
---

Read this skill at the start of work in a managed cloud environment, including
resumed work. Before building or running Docker containers, read
[Docker in Docker](references/docker.md) and follow its proxy and CA guidance.

Use `cloud_environment.environment_status` at the start of work in a managed cloud
environment and when diagnosing network or authentication failures. It takes no
arguments. The runtime selects the instance and checks access as the task's actor.
The result describes the thread's managed instance; it does not describe extra
attached environments or the latest editable configuration draft.

Before network work, read [Cloud environment networking](references/networking.md)
and inspect the selected executor's `/etc/codex/network-policy.json`. If the
supported policy snapshot reports `vpn_configured: true`, also read
[Tailscale VPN access](references/vpn.md). The flag indicates configuration,
not VPN health. Also read the VPN reference when explicitly diagnosing VPN access,
even if the flag is missing or false. `environment_status` reports HTTP policy
and credential readiness, not TCP grants or VPN health.

Use the returned network policy, secret bindings, runtime variable names, and
outbound identity aliases to plan commands. Do not print credential values, dump
the process environment, or inspect secret files to discover their contents.
A configured variable may hold a proxy placeholder; that alone does not mean its
credential is missing. Use the configured SDK or CLI normally.

Treat desired configuration and observed readiness separately. Require
`observations_current: true` and the individual state `ready` before treating a
secret, runtime variable, or outbound identity as ready. Network policy is applied
only when its current state is `enforced`. Missing or any other states, including
`skipped` and `unsupported`, do not establish readiness. Recheck after setup
completes. Ready observations describe setup, not guaranteed authorization for
every remote API call. Diagnose the actual command's error too.

For CLI or SDK profile selection, read the worker's non-secret JSON manifest at
`OIC_MANIFEST_PATH`, if present. Version 1 contains a `connections` list. Select
the entry whose `alias` matches the identity needed for the task; `is_default`
identifies the provider's default, not necessarily the intended identity. Use the
selected entry's fields to set these environment variables for that command only:

| `provider_kind` | Environment variable ← manifest field |
| --- | --- |
| `azure` | `IDENTITY_ENDPOINT` ← `identity_endpoint`; `AZURE_CONFIG_DIR` ← `config_dir` |
| `aws` | `AWS_PROFILE` ← `alias`; `AWS_CONFIG_FILE` ← `config_file` |
| `gcp` | `CLOUDSDK_CONFIG` ← `config_dir`; `CLOUDSDK_ACTIVE_CONFIG_NAME` ← `configuration_name`; `GOOGLE_APPLICATION_CREDENTIALS` ← `credentials_file` |

Preserve the inherited runtime authentication headers and guard variables. Use
credential file paths as selectors without reading or printing their contents.
Do not invent aliases, replace injected credentials, or start interactive login
merely because a token is not visible. Inspect the entry's `setup` outcome when
diagnosing CLI failures; a warning does not establish successful CLI setup. If
the manifest version, required entry, or selector fields are unavailable or
unsupported, report the missing setup instead of silently using another identity.

This plugin reads runtime context. Configuration changes require the environment
configuration workflow and its user review. If the tool reports no attached
managed environment, do not reuse an instance ID or readiness result from a prior
turn.

exec
/bin/bash -lc "git log -1 && rg --files -g AGENTS.md -g '*models*' -g package.json" in /home/hatch/workspace/witan
 succeeded in 46ms:
commit ae6e482308bb8c803cddb834e6ec08844094c165
Author: xiao-do <xiao-do@local>
Date:   Wed Oct 21 20:02:28 2026 +0800

    fix: address astra implementation review (3 P1 / 5 P2 / 1 P3)
    
    - P1-1/P1-2: participant-id derivation can no longer collapse or bypass
      admission — source id reused only for the source's own model, batch
      collisions and occupied-id connection mismatches are hard errors,
      admission judged on final entries
    - P1-3: reasoning_effort resolved at load time (warn + strip invalid
      from the effective config, never crash, file untouched)
    - P2-4: existing participants are patched field-by-field; unrelated
      fields (system_prompt, existing effort) are preserved
    - P2-5: config edits are YAML source-range splices; untouched sections
      stay byte-identical
    - P2-6: bare 'witan models' is read-only again; interactivity requires
      --interactive
    - P2-7: Gemini discovery paginates and falls back to catalog on
      404/405; claude-code catalog entries added; exit code derives from
      per-source statuses; save mode still reports failed sources
    - P2-8: integration tests cover save->activate->deliberate, collision,
      quota inheritance, two-account same-model, load-time effort
    - P3-9: reasoning_effort labeling, storage-only disclosure, JSON schema
      documented in the spec, free_tier yes/no/unknown
package.json
src/models/models.test.ts
docs/guides/witan-models.md

exec
/bin/bash -lc 'git status --short; find .. -name AGENTS.md -print; cat src/config/edit.ts src/config/loader.ts' in /home/hatch/workspace/witan
 succeeded in 6559ms:
?? scratch/
../research_notes/multi-model-deliberation-research-20261018-1201/AGENTS.md
../ts-spaces/space/AGENTS.md
/**
 * Source-level config editing for `witan models`.
 *
 * Safety rules (spec, astra R1 P1-4; impl review P2-5):
 * - Edit the raw YAML source, NEVER the loadConfig() output: that output
 *   has ${ENV_VAR} references expanded, and serializing it would persist
 *   plaintext secrets to disk.
 * - Edits are applied as source-range splices computed from the YAML
 *   parser's node ranges. Untouched sections keep their exact original
 *   bytes (comments, flow style, blank lines); only the targeted
 *   participant fields / roles section are (re)written.
 * - The edited document must pass full validation before anything is
 *   written; writes go through a temp file + atomic rename, so a failure
 *   or cancellation leaves the original file byte-identical.
 */
import { readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs';
import { parse, parseDocument, stringify, isMap, type YAMLMap } from 'yaml';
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

/** Field-level patch for an existing participant (null removes the field). */
export interface ParticipantPatch {
  model?: string;
  reasoning_effort?: string | null;
}

export interface ConfigEdits {
  /** Participants that do not exist yet; written as full entries. */
  newParticipants?: Record<string, ParticipantConfig>;
  /** Existing participants; only the named fields are touched. */
  patchParticipants?: Record<string, ParticipantPatch>;
  roles?: RolesConfig;
}

interface Splice { start: number; end: number; text: string }

const lineStart = (text: string, offset: number) => text.lastIndexOf('\n', offset - 1) + 1;
const indentAt = (text: string, offset: number) => offset - lineStart(text, offset);
const scalarText = (value: string) => stringify(value).replace(/\n$/, '');

function blockEntry(id: string, entry: ParticipantConfig, indent: number): string {
  const pad = ' '.repeat(indent);
  const body = stringify(entry).replace(/\n$/, '');
  const bodyIndented = body.split('\n').map((l) => ' '.repeat(indent + 2) + l).join('\n');
  return `${pad}${scalarText(id)}:\n${bodyIndented}`;
}

function findPair(map: YAMLMap, key: string) {
  return map.items.find((item) => {
    const k = item.key as { value?: unknown } | null;
    return k != null && typeof k === 'object' && 'value' in k && k.value === key;
  });
}

function rangeOf(node: unknown): [number, number, number] {
  const r = (node as { range?: [number, number, number] }).range;
  if (!r) throw new Error('YAML node has no source range; cannot splice safely');
  return r;
}

/**
 * Splice that inserts whole lines at a node boundary. YAML range semantics
 * differ by node kind (a block map's valueEnd includes its last line's
 * newline; a scalar's does not), so normalize here: the inserted block
 * starts on its own line and is newline-terminated when more content
 * follows, without ever gluing onto a neighbour or adding a blank line.
 */
function insertLinesAt(text: string, pos: number, block: string): Splice {
  const prevNl = pos === 0 || text[pos - 1] === '\n';
  const atNl = pos < text.length && text[pos] === '\n';
  const prefix = prevNl ? '' : '\n';
  const suffix = atNl || pos >= text.length ? '' : '\n';
  return { start: pos, end: pos, text: prefix + block + suffix };
}

/** End offset for replacing a node, keeping one trailing newline in place. */
function replaceEnd(text: string, vs: number, ve: number): number {
  return ve > vs && text[ve - 1] === '\n' ? ve - 1 : ve;
}

/** Apply edits as source splices; untouched bytes are preserved exactly. */
export function editConfigText(text: string, edits: ConfigEdits): string {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new Error(`Config YAML parse error: ${doc.errors[0].message}`);
  const splices: Splice[] = [];
  const appends: string[] = [];

  const participantsNode = doc.getIn(['participants'], true) as YAMLMap | undefined;
  const newEntries = Object.entries(edits.newParticipants ?? {});
  const patches = Object.entries(edits.patchParticipants ?? {});

  if (participantsNode !== undefined && !isMap(participantsNode)) {
    throw new Error('participants section is not a mapping; refusing to edit');
  }

  if (participantsNode && isMap(participantsNode)) {
    const pm = participantsNode;
    const firstKeyIndent = pm.items.length > 0 ? indentAt(text, rangeOf(pm.items[0].key)[0]) : 2;

    // --- patches on existing entries (field-level, byte-surgical) ---
    for (const [id, patch] of patches) {
      const pair = findPair(pm, id);
      if (!pair) throw new Error(`Cannot patch unknown participant "${id}"`);
      const entryNode = pair.value as YAMLMap;
      if (!isMap(entryNode)) throw new Error(`Participant "${id}" is not a mapping; refusing to edit`);
      const keyIndent = entryNode.items.length > 0 ? indentAt(text, rangeOf(entryNode.items[0].key)[0]) : firstKeyIndent + 2;
      const setField = (field: string, value: string | null) => {
        const fp = findPair(entryNode, field);
        if (value === null) {
          if (!fp) return;
          const [ks] = rangeOf(fp.key);
          const [, ve] = rangeOf(fp.value);
          if (entryNode.flow) {
            // Remove "key: value" plus one separating comma.
            const after = text.slice(ve, entryNode.range?.[1] ?? ve);
            const commaAfter = after.startsWith(',');
            if (commaAfter) splices.push({ start: ks, end: ve + 1, text: '' });
            else {
              const before = text.slice(entryNode.range?.[0] ?? ks, ks);
              const commaBefore = before.lastIndexOf(',');
              splices.push({ start: commaBefore >= 0 ? (entryNode.range?.[0] ?? ks) + commaBefore : ks, end: ve, text: '' });
            }
          } else {
            const from = lineStart(text, ks);
            let to = ve;
            if (text[to] === '\n') to += 1; // newline outside the value range: consume it
            splices.push({ start: from, end: to, text: '' });
          }
          return;
        }
        if (fp) {
          const [vs, ve] = rangeOf(fp.value);
          splices.push({ start: vs, end: ve, text: scalarText(value) });
        } else if (entryNode.flow) {
          const [, ve] = rangeOf(entryNode);
          splices.push({ start: ve - 1, end: ve - 1, text: `, ${field}: ${scalarText(value)}` });
        } else {
          const [, ve] = rangeOf(entryNode);
          splices.push(insertLinesAt(text, ve, `${' '.repeat(keyIndent)}${field}: ${scalarText(value)}`));
        }
      };
      if (patch.model !== undefined) setField('model', patch.model);
      if (patch.reasoning_effort !== undefined) setField('reasoning_effort', patch.reasoning_effort);
    }

    // --- new entries ---
    if (newEntries.length > 0) {
      if (pm.flow) {
        const [, ve] = rangeOf(pm);
        const inner = newEntries
          .map(([id, e]) => `${scalarText(id)}: ${stringify(e, { collectionStyle: 'flow' }).replace(/\n$/, '')}`)
          .join(', ');
        splices.push({ start: ve - 1, end: ve - 1, text: pm.items.length > 0 ? `, ${inner}` : inner });
      } else if (pm.items.length === 0) {
        const [vs, ve] = rangeOf(pm);
        const body = newEntries.map(([id, e]) => blockEntry(id, e, firstKeyIndent)).join('\n');
        splices.push({ start: vs, end: replaceEnd(text, vs, ve), text: `\n${body}` });
      } else {
        const [, ve] = rangeOf(pm);
        const body = newEntries.map(([id, e]) => blockEntry(id, e, firstKeyIndent)).join('\n');
        splices.push(insertLinesAt(text, ve, body));
      }
    }
  } else if (newEntries.length > 0 || patches.length > 0) {
    if (patches.length > 0) throw new Error('Cannot patch participants: no participants section');
    const body = newEntries.map(([id, e]) => blockEntry(id, e, 2)).join('\n');
    appends.push(`participants:\n${body}`);
  }

  // --- roles replacement ---
  if (edits.roles) {
    const rolesNode = doc.getIn(['roles'], true) as YAMLMap | undefined;
    if (rolesNode && isMap(rolesNode)) {
      const [vs, ve] = rangeOf(rolesNode);
      if (rolesNode.flow) {
        splices.push({ start: vs, end: ve, text: stringify(edits.roles, { collectionStyle: 'flow' }).replace(/\n$/, '') });
      } else {
        const keyIndent = rolesNode.items.length > 0 ? indentAt(text, rangeOf(rolesNode.items[0].key)[0]) : 2;
        const body = stringify(edits.roles).replace(/\n$/, '');
        const indented = body.split('\n').map((l, i) => (i === 0 ? l : ' '.repeat(keyIndent) + l)).join('\n');
        splices.push({ start: vs, end: replaceEnd(text, vs, ve), text: indented });
      }
    } else if (rolesNode !== undefined) {
      throw new Error('roles section is not a mapping; refusing to edit');
    } else {
      const body = stringify(edits.roles).replace(/\n$/, '');
      appends.push(`roles:\n${body}`);
    }
  }

  splices.sort((a, b) => b.start - a.start);
  let out = text;
  for (const s of splices) {
    out = out.slice(0, s.start) + s.text + out.slice(s.end);
  }
  if (appends.length > 0) {
    if (!out.endsWith('\n')) out += '\n';
    out += appends.join('\n') + '\n';
  }
  return out;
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
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { DEFAULT_CONFIG, type WitanConfig } from './types.js';
import { validateConsensusV2Config } from '../consensus/types.js';
import { resolveReasoningEffort } from '../models/catalog.js';

export function defaultConfigPath(): string {
  return join(homedir(), '.witan', 'config.yaml');
}

/** Expand ${VAR} from environment. Empty string when unset. Exported for testing. */
export function expandEnv(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] || '');
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)]));
  }
  return value;
}

export function loadConfig(explicitPath?: string): WitanConfig {
  const path = explicitPath ?? defaultConfigPath();
  // An explicitly given path must exist (R14). Only the default path may
  // fall back to built-in defaults.
  if (explicitPath && !existsSync(path)) {
    throw new Error(`Config file not found: ${path}`);
  }
  let raw: unknown = {};
  if (existsSync(path)) {
    raw = parse(readFileSync(path, 'utf-8'));
    if (!isObject(raw) || Object.keys(raw).length === 0) throw new Error('Config document must be a non-empty mapping');
  }
  // Always expand env, including the built-in default (R13).
  const expanded = expandEnv({ ...structuredClone(DEFAULT_CONFIG), ...(raw as object) }) as WitanConfig;
  resolveEfforts(expanded);
  return expanded;
}

/**
 * Catalog-check every participant's reasoning_effort at load time.
 * Invalid values warn (stderr) and are removed from the EFFECTIVE config
 * so they can never be passed through silently; the raw file is not
 * rewritten. Unverifiable values (model not in catalog) warn but stay.
 */
function resolveEfforts(config: WitanConfig): void {
  if (!config.participants || typeof config.participants !== 'object') return;
  for (const [id, p] of Object.entries(config.participants)) {
    if (!p || typeof p !== 'object' || typeof p.reasoning_effort !== 'string') continue;
    const r = resolveReasoningEffort(p.transport, p.model, p.reasoning_effort);
    if (r.state === 'invalid') {
      console.error(`[witan] participant "${id}": ${r.warning}`);
      delete p.reasoning_effort;
    } else if (r.state === 'unverified') {
      console.error(`[witan] participant "${id}": ${r.warning}`);
    }
  }
}

/**
 * Validate role assignments and protocol preconditions BEFORE any model
 * call (R15). Throws on error.
 */
export function validateConfig(config: WitanConfig): void {
  if (!isObject(config)) throw new Error('Config is empty or invalid');
  if (config.version !== 1) throw new Error('Config version must be 1');
  if (!isObject(config.participants)) throw new Error('participants must be an object');
  const participants = config.participants;
  const ids = Object.keys(participants);
  if (ids.length === 0) throw new Error('No participants configured');

  const roles = config.roles;
  if (!isObject(roles)) throw new Error('Missing or invalid roles section');
  const check = (role: string, id: string) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error(`Role "${role}" must reference a non-empty participant ID`);
    if (!ids.includes(id)) throw new Error(`Role "${role}" references unknown participant "${id}"`);
  };
  if (!Array.isArray(roles.deliberators) || roles.deliberators.length === 0) {
    throw new Error('At least one deliberator is required');
  }
  // Duplicate deliberator IDs would corrupt per-participant state (R15).
  const dupes = roles.deliberators.filter((d, i) => roles.deliberators.indexOf(d) !== i);
  if (dupes.length > 0) throw new Error(`Duplicate deliberator IDs: ${[...new Set(dupes)].join(', ')}`);
  for (const d of roles.deliberators) check('deliberators', d);
  check('decider', roles.decider);
  check('summarizer', roles.summarizer);
  check('verifier', roles.verifier);

  // Rounds: bounded positive integer.
  if (config.deliberation !== undefined && !isObject(config.deliberation)) {
    throw new Error('deliberation must be an object');
  }
  const maxRounds = config.deliberation?.max_rounds === undefined ? 3 : config.deliberation.max_rounds;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 10) {
    throw new Error(`deliberation.max_rounds must be an integer 1..10, got ${maxRounds}`);
  }

  // Consensus v2 section: range-checked when present (defaults fill the rest).
  if (config.consensus_v2 !== undefined) {
    validateConsensusV2Config(config.consensus_v2);
  }

  // Quota hints must be sane numbers when present.
  for (const [id, p] of Object.entries(participants)) {
    if (!id.trim() || !isObject(p)) throw new Error(`Participant "${id}": must be an object with a non-empty ID`);
    if (p.quota !== undefined) {
      if (!isObject(p.quota)) throw new Error(`Participant "${id}": quota must be an object`);
      for (const k of ['rpm', 'rpd'] as const) {
        const v = p.quota[k];
        if (v !== undefined && (!Number.isFinite(v) || (v as number) <= 0)) {
          throw new Error(`Participant "${id}": quota.${k} must be a positive number, got ${v}`);
        }
      }
    }
    if (!['codex-cli', 'claude-code', 'gemini-api', 'openai-compatible', 'mock'].includes(p.transport)) {
      throw new Error(`Participant "${id}": unsupported transport "${p.transport}"`);
    }
    for (const field of ['model', 'base_url', 'api_key', 'system_prompt', 'quota_group', 'reasoning_effort'] as const) {
      if (p[field] !== undefined && typeof p[field] !== 'string') {
        throw new Error(`Participant "${id}": ${field} must be a string`);
      }
    }
    if (p.free_tier !== undefined && typeof p.free_tier !== 'boolean') {
      throw new Error(`Participant "${id}": free_tier must be a boolean`);
    }
    if (p.quota_group !== undefined && !p.quota_group.trim()) throw new Error(`Participant "${id}": quota_group must be non-empty`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

exec
/bin/bash -lc 'cat src/models/command.ts' in /home/hatch/workspace/witan
 succeeded in 0ms:
/**
 * `witan models` command: discovery listing, candidate saving, activation.
 *
 * Modes:
 * - default: read-only listing (table, or --json for machines)
 * - --models a/b,c/d[@effort]: save selected candidates as participants
 * - --activate: additionally assign the saved set to roles
 * - --interactive (TTY): numbered multi-select prompts
 *
 * Saving edits the raw YAML source (env references stay unexpanded);
 * existing participants are patched field-by-field (unrelated fields are
 * preserved); activation is refused for transports that fail zero-tool
 * admission, judged on the final participant entries.
 */
import { createInterface } from 'node:readline/promises';
import type { WitanConfig, ParticipantConfig, RolesConfig } from '../config/types.js';
import { loadConfig } from '../config/loader.js';
import {
  readRawConfig, rawParticipant, inheritConnection, editConfigText, writeConfigAtomic,
  type RawConfigFile, type ParticipantPatch,
} from '../config/edit.js';
import { discoverAll, transportAdmitted, type SourceDiscovery, type DiscoveredModel, type TransportListers } from './discovery.js';
import { resolveReasoningEffort } from './catalog.js';

export interface ModelsCommandOptions {
  config?: string;
  json?: boolean;
  interactive?: boolean;
  models?: string;
  activate?: boolean;
}

export interface Selection {
  source: string;
  model: string;
  effort?: string;
}

const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_.-]+/g, '-');

/**
 * Participant id for a selection. The source id is reused ONLY for the
 * source's own configured model; every other model gets a suffixed id, so
 * distinct selections can never silently collapse into one participant.
 */
export function participantIdFor(raw: Record<string, unknown>, sel: Selection): string {
  const sourceEntry = rawParticipant(raw, sel.source);
  if (sourceEntry && sourceEntry.model !== undefined && sourceEntry.model === sel.model) {
    return sel.source;
  }
  return `${sel.source}-${sanitize(sel.model)}`;
}

export function parseSelections(spec: string): Selection[] {
  const out: Selection[] = [];
  const seen = new Map<string, Selection>();
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [head, effort] = trimmed.split('@');
    const slash = head.indexOf('/');
    if (slash <= 0 || slash === head.length - 1) {
      throw new Error(`Invalid selection "${trimmed}": expected <source>/<model>[@<effort>]`);
    }
    const sel: Selection = { source: head.slice(0, slash), model: head.slice(slash + 1), effort: effort || undefined };
    const key = `${sel.source}/${sel.model}`;
    const prev = seen.get(key);
    if (prev) {
      if (prev.effort !== sel.effort) {
        throw new Error(`Conflicting selections for "${key}": efforts "${prev.effort}" vs "${sel.effort}"`);
      }
      continue; // exact duplicate: deduplicate
    }
    seen.set(key, sel);
    out.push(sel);
  }
  return out;
}

export interface SavePlan {
  newParticipants: Record<string, ParticipantConfig>;
  patchParticipants: Record<string, ParticipantPatch>;
  roles?: RolesConfig;
  savedIds: string[];
  warnings: string[];
}

function sameConnection(a: ParticipantConfig, b: ParticipantConfig): boolean {
  return a.transport === b.transport
    && (a.base_url ?? '') === (b.base_url ?? '')
    && (a.api_key ?? '') === (b.api_key ?? '')
    && (a.quota_group ?? '') === (b.quota_group ?? '');
}

export function buildSave(
  rawFile: RawConfigFile,
  discoveries: SourceDiscovery[],
  selections: Selection[],
  activate: boolean,
  config: WitanConfig
): SavePlan {
  const warnings: string[] = [];
  const newParticipants: Record<string, ParticipantConfig> = {};
  const patchParticipants: Record<string, ParticipantPatch> = {};
  const bySource = new Map(discoveries.map((d) => [d.source, d]));
  const idOwners = new Map<string, Selection>();
  const savedIds: string[] = [];
  /** Final effective entries (for admission checks), keyed by participant id. */
  const finalTransports = new Map<string, string>();

  for (const sel of selections) {
    const disc = bySource.get(sel.source);
    if (!disc) throw new Error(`Unknown source "${sel.source}" (not a configured participant)`);
    if (!disc.models.some((m) => m.model === sel.model)) {
      throw new Error(`Model "${sel.model}" was not discovered for source "${sel.source}"`);
    }
    const sourceRaw = rawParticipant(rawFile.raw, sel.source);
    if (!sourceRaw) throw new Error(`Source "${sel.source}" missing from raw config`);
    const id = participantIdFor(rawFile.raw, sel);
    const owner = idOwners.get(id);
    if (owner && (owner.source !== sel.source || owner.model !== sel.model)) {
      throw new Error(
        `Participant id collision: "${owner.source}/${owner.model}" and "${sel.source}/${sel.model}" both map to "${id}". ` +
        'Rename one of the sources in your config first.'
      );
    }
    idOwners.set(id, sel);
    savedIds.push(id);

    // Validate the requested effort against the catalog up front.
    let effortToStore: string | undefined;
    let effortInvalid = false;
    if (sel.effort !== undefined) {
      const resolution = resolveReasoningEffort(sourceRaw.transport, sel.model, sel.effort);
      if (resolution.state === 'invalid') {
        warnings.push(`${id}: ${resolution.warning} (not stored)`);
        effortInvalid = true;
      } else {
        if (resolution.state === 'unverified') warnings.push(`${id}: ${resolution.warning}`);
        effortToStore = sel.effort;
      }
    }

    const existing = rawParticipant(rawFile.raw, id);
    if (existing) {
      // Patch path: the existing entry must be the same connection,
      // otherwise this id belongs to a different account — refuse.
      if (!sameConnection(existing, sourceRaw)) {
        throw new Error(
          `Participant "${id}" already exists with a different connection (transport/endpoint/credentials) ` +
          `than source "${sel.source}". Rename it manually before saving.`
        );
      }
      const patch: ParticipantPatch = {};
      if (existing.model !== sel.model) patch.model = sel.model;
      if (effortToStore !== undefined) patch.reasoning_effort = effortToStore;
      else if (effortInvalid && existing.reasoning_effort !== undefined) patch.reasoning_effort = null;
      if (Object.keys(patch).length > 0) patchParticipants[id] = patch;
      finalTransports.set(id, existing.transport);
    } else {
      const entry = inheritConnection(sourceRaw);
      entry.model = sel.model;
      if (effortToStore !== undefined) entry.reasoning_effort = effortToStore;
      newParticipants[id] = entry;
      finalTransports.set(id, entry.transport);
    }
  }

  let roles: RolesConfig | undefined;
  if (activate) {
    const blocked = savedIds.filter((id) => {
      const transport = finalTransports.get(id);
      return !transport || !transportAdmitted({ id, transport, freeTier: 'unknown' });
    });
    if (blocked.length > 0) {
      throw new Error(
        `Activation refused: ${blocked.join(', ')} — their transports do not meet zero-tool deliberation admission. ` +
        'They can be saved as candidates, but cannot hold deliberation roles.'
      );
    }
    const current = config.roles;
    const pick = (currentId: string, fallbackIdx: number) =>
      savedIds.includes(currentId) ? currentId : savedIds[Math.min(fallbackIdx, savedIds.length - 1)];
    roles = {
      deliberators: savedIds,
      decider: pick(current.decider, 0),
      summarizer: pick(current.summarizer, 0),
      verifier: pick(current.verifier, Math.min(1, savedIds.length - 1)),
    };
  }
  return { newParticipants, patchParticipants, roles, savedIds, warnings };
}

export async function runModelsCommand(
  opts: ModelsCommandOptions,
  deps: { listers?: TransportListers } = {}
): Promise<void> {
  const config: WitanConfig = loadConfig(opts.config);
  let rawFile: RawConfigFile | null = null;
  try {
    rawFile = readRawConfig(opts.config);
  } catch {
    rawFile = null; // listing still works from defaults; saving will refuse
  }
  const discoveries = await discoverAll(config, deps.listers);

  let selections: Selection[] = [];
  if (opts.models) selections = parseSelections(opts.models);

  let activate = opts.activate === true;
  let tablePrinted = false;
  if (opts.interactive && !opts.models && !opts.json) {
    if (!process.stdin.isTTY) {
      console.log('(interactive mode needs a TTY; listing only)');
    } else {
      printTable(discoveries);
      tablePrinted = true;
      const picked = await interactiveSelect(discoveries);
      selections = picked.selections;
      activate = picked.activate;
    }
  }

  let plan: SavePlan | undefined;
  if (selections.length > 0) {
    if (!rawFile) {
      throw new Error('No config file to write to. Run `witan init` first, then configure your providers.');
    }
    plan = buildSave(rawFile, discoveries, selections, activate, config);
    const newText = editConfigText(rawFile.text, {
      newParticipants: plan.newParticipants,
      patchParticipants: plan.patchParticipants,
      roles: plan.roles,
    });
    writeConfigAtomic(rawFile.path, newText);
  }

  if (opts.json) {
    console.log(JSON.stringify({
      sources: discoveries.map(toJsonSource),
      ...(plan ? { saved: plan.savedIds } : {}),
      ...(plan?.roles ? { roles: plan.roles } : {}),
      ...(plan?.warnings.length ? { warnings: plan.warnings } : {}),
    }, null, 2));
  } else {
    if (!plan) {
      if (!tablePrinted) printTable(discoveries);
      if (!opts.models && !opts.interactive) {
        console.log('\n(listing only. --interactive to pick, or --models <source>/<model>,... to save; add --activate to assign roles.)');
      }
    } else {
      // In save mode, still surface per-source failures compactly.
      for (const d of discoveries) {
        if (d.status !== 'ok') console.log(`  ! source ${d.source}: ${d.status}${d.detail ? ` — ${d.detail}` : ''}`);
      }
    }
    for (const w of plan?.warnings ?? []) console.log(`  ! ${w}`);
    if (plan) {
      console.log(`\nSaved participants: ${plan.savedIds.join(', ')}`);
      if (plan.roles) {
        console.log(`Roles: deliberators=[${plan.roles.deliberators.join(', ')}], decider=${plan.roles.decider}, summarizer=${plan.roles.summarizer}, verifier=${plan.roles.verifier}`);
      } else {
        console.log('(saved as candidates only — not activated into roles)');
      }
      const storedEffort =
        Object.values(plan.newParticipants).some((e) => e.reasoning_effort !== undefined) ||
        Object.values(plan.patchParticipants).some((p) => typeof p.reasoning_effort === 'string');
      if (storedEffort) {
        console.log('Note: reasoning_effort is stored as a preset. Runtime request encoding is not implemented yet (roadmap), so it does not affect generation yet.');
      }
    }
    if (discoveries.some((d) => d.freeTier === 'yes')) {
      console.log('\nNote: free-tier sources are flagged in config. Free-tier inputs may be used by the provider to improve their products — do not deliberate unpublished material on them unknowingly.');
    }
  }

  // Exit code: non-zero only when every source failed discovery.
  const allFailed = discoveries.length > 0 && discoveries.every((d) => d.status === 'error' || d.status === 'no_auth');
  if (allFailed) process.exitCode = 1;
}

function toJsonSource(d: SourceDiscovery) {
  return {
    source: d.source,
    transport: d.transport,
    status: d.status,
    detail: d.detail,
    admitted_zero_tool: d.admitted,
    free_tier: d.freeTier,
    models: d.models.map((m: DiscoveredModel) => ({
      model: m.model,
      verified: m.verified,
      reasoning_effort_options: m.catalog ? m.catalog.reasoningEffortOptions : null,
      note: m.catalog?.note,
    })),
  };
}

function printTable(discoveries: SourceDiscovery[]): void {
  console.log('Model discovery (no generation calls made). Enumeration success does not');
  console.log('guarantee generation availability.\n');
  for (const d of discoveries) {
    const status = d.status === 'ok' ? 'OK  ' : d.status.toUpperCase().slice(0, 4);
    console.log(`${status} ${d.source} (${d.transport})${d.admitted ? '' : '  [not admitted for deliberation: zero-tool policy]'}${d.freeTier === 'yes' ? '  [free tier]' : ''}`);
    if (d.detail) console.log(`      ${d.detail}`);
    for (const m of d.models) {
      const effort = m.catalog
        ? (m.catalog.reasoningEffortOptions.length > 0
          ? `reasoning_effort: ${m.catalog.reasoningEffortOptions.join('/')}`
          : 'reasoning_effort: unsupported')
        : 'reasoning_effort: unknown';
      console.log(`      - ${d.source}/${m.model}${m.verified ? '' : ' (catalog, unverified)'}  [${effort}]${m.catalog?.note ? `  ${m.catalog.note}` : ''}`);
    }
    if (d.models.length === 0) console.log('      (no models)');
  }
}

async function interactiveSelect(discoveries: SourceDiscovery[]): Promise<{ selections: Selection[]; activate: boolean }> {
  const flat: { disc: SourceDiscovery; model: DiscoveredModel }[] = [];
  for (const d of discoveries) for (const m of d.models) flat.push({ disc: d, model: m });
  if (flat.length === 0) return { selections: [], activate: false };
  console.log('\nSelect participants to save (comma-separated numbers, empty to cancel):');
  flat.forEach((f, i) => {
    console.log(`  ${i + 1}. ${f.disc.source}/${f.model.model}${f.disc.admitted ? '' : ' (candidate only — cannot be activated)'}`);
  });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('> ');
    const idxs = answer.split(',').map((s) => Number(s.trim()) - 1).filter((n) => Number.isInteger(n) && n >= 0 && n < flat.length);
    const selections: Selection[] = [];
    for (const i of idxs) {
      const f = flat[i];
      let effort: string | undefined;
      const options = f.model.catalog?.reasoningEffortOptions ?? [];
      if (options.length > 0) {
        const a = await rl.question(`reasoning_effort for ${f.disc.source}/${f.model.model} (${options.join('/')}, empty = unset): `);
        if (a.trim()) {
          if (!options.includes(a.trim())) {
            console.log(`  ! "${a.trim()}" is not a native option; leaving unset`);
          } else {
            effort = a.trim();
          }
        }
      }
      selections.push({ source: f.disc.source, model: f.model.model, effort });
    }
    let activate = false;
    if (selections.length > 0) {
      const a = await rl.question('Activate this set into deliberation roles? (y/N): ');
      activate = a.trim().toLowerCase() === 'y';
    }
    return { selections, activate };
  } finally {
    rl.close();
  }
}

exec
/bin/bash -lc 'cat src/models/catalog.ts src/models/discovery.ts' in /home/hatch/workspace/witan
 succeeded in 0ms:
/**
 * Model capabilities catalog.
 *
 * Witan-maintained static metadata, shipped with the package. The catalog
 * ANNOTATES discovery results; it is not a whitelist — models discovered
 * live but absent here are listed normally, with capabilities "unknown".
 *
 * "Unknown" and "unsupported" are different states and must never be
 * conflated: unknown means we have no verified data for that
 * model/transport combination; unsupported means a verified empty option
 * list.
 *
 * reasoning_effort values are the model's NATIVE option values (e.g.
 * GPT's low/medium/high/xhigh/max/ultra). Witan stores and passes them
 * through unchanged — no normalized scale, no mapping table.
 */

export interface CatalogEntry {
  /** Native reasoning-effort option values. Empty array = verified unsupported. Undefined (no entry) = unknown. */
  reasoningEffortOptions: string[];
  /** The model's own default when the parameter is omitted, if verified. */
  defaultEffort?: string;
  note?: string;
}

const CATALOG: Record<string, CatalogEntry> = {
  // Codex CLI (ChatGPT subscription). Options per the CLI's model
  // configuration as observed 2026-10; CLI transports have no live model
  // enumeration, so the catalog is also their discovery source.
  'codex-cli:gpt-6.1-sol': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login',
  },
  'codex-cli:gpt-6-sol': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login',
  },
  'codex-cli:gpt-6-luna': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login',
  },
  'codex-cli:gpt-6-astra': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login; consumes quota very fast',
  },
  // OpenAI API models reachable through the openai-compatible transport.
  'openai-compatible:gpt-6.1-sol': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  },
  // Gemini API: three thinking tiers exposed by the API surface witan uses.
  'gemini-api:gemini-3.8-flash': {
    reasoningEffortOptions: ['low', 'medium', 'high'],
    note: 'free-tier eligible on AI Studio keys (account-dependent)',
  },
  'gemini-api:gemini-3.8-pro': {
    reasoningEffortOptions: ['low', 'medium', 'high'],
    note: 'no free quota on AI Studio free tier',
  },
  // Claude Code CLI: the CLI exposes no per-model native effort tiers to
  // witan, so through this transport no reasoning_effort options are
  // selectable (verified-unsupported via this transport, not a claim
  // about the models themselves).
  'claude-code:claude-sonnet-5': {
    reasoningEffortOptions: [],
    note: 'via Claude Code CLI subscription login; no effort tiers exposed by the CLI',
  },
  // Mock transport: deterministic test double.
  'mock:mock': { reasoningEffortOptions: [] },
};

/** Look up catalog metadata. Undefined = unknown (NOT unsupported). */
export function lookupCatalog(transport: string, model: string): CatalogEntry | undefined {
  return CATALOG[`${transport}:${model}`];
}

/** All model ids the catalog knows for a transport (catalog-only discovery). */
export function catalogModelsForTransport(transport: string): string[] {
  return Object.keys(CATALOG)
    .filter((k) => k.startsWith(`${transport}:`))
    .map((k) => k.slice(transport.length + 1));
}

export type EffortResolution =
  | { state: 'unset' }
  | { state: 'ok'; requested: string; effective: string }
  | { state: 'unverified'; requested: string; effective: string; warning: string }
  | { state: 'invalid'; requested: string; effective?: string; warning: string };

/**
 * Resolve a participant's configured reasoning_effort against the catalog.
 * Invalid values are never passed through silently: the effective setting
 * falls back to omitting the parameter (provider default).
 */
export function resolveReasoningEffort(transport: string, model: string | undefined, requested?: string): EffortResolution {
  if (requested === undefined) return { state: 'unset' };
  const entry = model ? lookupCatalog(transport, model) : undefined;
  if (!entry) {
    return {
      state: 'unverified',
      requested,
      effective: requested,
      warning: `reasoning_effort "${requested}" cannot be verified for ${transport}/${model ?? '(default model)'} (not in catalog); kept as configured`,
    };
  }
  if (entry.reasoningEffortOptions.length === 0) {
    return {
      state: 'invalid',
      requested,
      warning: `reasoning_effort "${requested}" set but ${transport}/${model} does not support reasoning effort; the parameter will be omitted (provider default applies)`,
    };
  }
  if (!entry.reasoningEffortOptions.includes(requested)) {
    return {
      state: 'invalid',
      requested,
      warning: `reasoning_effort "${requested}" is not a native option for ${transport}/${model} (options: ${entry.reasoningEffortOptions.join(', ')}); the parameter will be omitted (provider default applies)`,
    };
  }
  return { state: 'ok', requested, effective: requested };
}
/**
 * Model discovery: per-source model listing with typed results.
 *
 * A "source" is a connection profile derived from an existing participant
 * entry (transport + endpoint + credentials). Discovery NEVER makes a
 * generation call — only model-list endpoints and local catalog data.
 * Failures are isolated per source: one bad source does not affect others.
 */
import OpenAI from 'openai';
import type { ParticipantConfig, WitanConfig } from '../config/types.js';
import type { ProviderStatus } from '../providers/types.js';
import { createProvider } from '../providers/factory.js';
import { catalogModelsForTransport, lookupCatalog, type CatalogEntry } from './catalog.js';

export type DiscoveryStatus = 'ok' | 'no_auth' | 'enumeration_unavailable' | 'error';
export type FreeTier = 'yes' | 'no' | 'unknown';

export interface SourceProfile {
  id: string;
  transport: string;
  baseUrl?: string;
  /** Expanded key, used for network calls only. Never written back to disk. */
  apiKey?: string;
  quotaGroup?: string;
  freeTier: FreeTier;
}

export interface DiscoveredModel {
  source: string;
  model: string;
  /** True when the model came from a live enumeration; false for catalog fallback. */
  verified: boolean;
  catalog?: CatalogEntry;
}

export interface SourceDiscovery {
  source: string;
  transport: string;
  status: DiscoveryStatus;
  detail?: string;
  /** Zero-tool deliberation admission for this source's transport. */
  admitted: boolean;
  freeTier: FreeTier;
  models: DiscoveredModel[];
}

interface ListerResult {
  status: DiscoveryStatus;
  detail?: string;
  models?: string[];
}

/** Transport listers, injectable for tests. */
export interface TransportListers {
  openaiCompatible(profile: SourceProfile): Promise<ListerResult>;
  gemini(profile: SourceProfile): Promise<ListerResult>;
  cliStatus(profile: SourceProfile): Promise<ProviderStatus>;
}

const TIMEOUT_MS = 15000;

export const defaultListers: TransportListers = {
  async openaiCompatible(profile) {
    if (!profile.apiKey) return { status: 'no_auth', detail: 'API key not configured' };
    try {
      const client = new OpenAI({ apiKey: profile.apiKey, baseURL: profile.baseUrl, maxRetries: 0 });
      const page = await client.models.list({ signal: AbortSignal.timeout(TIMEOUT_MS) });
      const models = page.data.map((m) => m.id).filter(Boolean).sort();
      return { status: 'ok', models };
    } catch (err) {
      const status = (err as { status?: number }).status;
      const msg = ((err as Error).message ?? '').slice(0, 200);
      if (status === 401) return { status: 'no_auth', detail: msg };
      if (status === 403 || status === 404 || status === 405) {
        return { status: 'enumeration_unavailable', detail: `model enumeration unavailable (HTTP ${status})` };
      }
      if (status === 429) return { status: 'error', detail: `rate limited during discovery (HTTP 429)` };
      return { status: 'error', detail: msg };
    }
  },

  async gemini(profile) {
    if (!profile.apiKey) return { status: 'no_auth', detail: 'API key not configured' };
    try {
      const models: string[] = [];
      let pageToken: string | undefined;
      // The models list paginates; follow nextPageToken (bounded).
      for (let page = 0; page < 5; page++) {
        const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
        url.searchParams.set('key', profile.apiKey);
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (res.status === 400 || res.status === 403) {
          return { status: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
        }
        if (res.status === 404 || res.status === 405) {
          return { status: 'enumeration_unavailable', detail: `model enumeration unavailable (HTTP ${res.status})` };
        }
        if (res.status === 429) return { status: 'error', detail: 'rate limited during discovery (HTTP 429)' };
        if (!res.ok) return { status: 'error', detail: `models list HTTP ${res.status}` };
        const body = (await res.json()) as { models?: { name?: string }[]; nextPageToken?: string };
        for (const m of body.models ?? []) {
          const name = (m.name ?? '').replace(/^models\//, '');
          if (name) models.push(name);
        }
        pageToken = body.nextPageToken;
        if (!pageToken) break;
      }
      return { status: 'ok', models: [...new Set(models)].sort() };
    } catch (err) {
      return { status: 'error', detail: (err as Error).message?.slice(0, 200) };
    }
  },

  async cliStatus(profile) {
    const provider = createProvider(profile.id, {
      transport: profile.transport,
      api_key: profile.apiKey,
      base_url: profile.baseUrl,
    });
    try {
      return await provider.checkAvailability();
    } finally {
      await provider.dispose?.();
    }
  },
};

/** Derive one source profile per configured participant. */
export function deriveSources(config: WitanConfig): SourceProfile[] {
  return Object.entries(config.participants).map(([id, p]) => ({
    id,
    transport: p.transport,
    baseUrl: p.base_url,
    apiKey: p.api_key,
    quotaGroup: p.quota_group,
    freeTier: p.free_tier === true ? 'yes' : p.free_tier === false ? 'no' : 'unknown',
  }));
}

/** Zero-tool admission for a transport, via its provider's declared toolPolicy. */
export function transportAdmitted(profile: SourceProfile): boolean {
  try {
    const provider = createProvider(profile.id, {
      transport: profile.transport,
      api_key: profile.apiKey,
      base_url: profile.baseUrl,
    });
    return provider.toolPolicy === 'disabled';
  } catch {
    return false;
  }
}

function annotate(source: string, transport: string, models: string[], verified: boolean): DiscoveredModel[] {
  return models.map((model) => ({
    source,
    model,
    verified,
    catalog: lookupCatalog(transport, model),
  }));
}

export async function discoverSource(
  profile: SourceProfile,
  listers: TransportListers = defaultListers
): Promise<SourceDiscovery> {
  const base = {
    source: profile.id,
    transport: profile.transport,
    admitted: transportAdmitted(profile),
    freeTier: profile.freeTier,
  };
  switch (profile.transport) {
    case 'openai-compatible': {
      const r = await listers.openaiCompatible(profile);
      if (r.status === 'ok') {
        return { ...base, status: 'ok', models: annotate(profile.id, profile.transport, r.models ?? [], true) };
      }
      if (r.status === 'enumeration_unavailable') {
        // Fall back to catalog-known models, clearly marked unverified.
        const known = catalogModelsForTransport(profile.transport);
        return {
          ...base,
          status: 'enumeration_unavailable',
          detail: r.detail,
          models: annotate(profile.id, profile.transport, known, false),
        };
      }
      return { ...base, status: r.status, detail: r.detail, models: [] };
    }
    case 'gemini-api': {
      const r = await listers.gemini(profile);
      if (r.status === 'ok') {
        return { ...base, status: 'ok', models: annotate(profile.id, profile.transport, r.models ?? [], true) };
      }
      if (r.status === 'enumeration_unavailable') {
        const known = catalogModelsForTransport(profile.transport);
        return {
          ...base,
          status: 'enumeration_unavailable',
          detail: r.detail,
          models: annotate(profile.id, profile.transport, known, false),
        };
      }
      return { ...base, status: r.status, detail: r.detail, models: [] };
    }
    case 'codex-cli':
    case 'claude-code': {
      // No reliable live enumeration: catalog is the source of truth,
      // binary status comes from the provider's own availability check.
      const known = catalogModelsForTransport(profile.transport);
      let status: DiscoveryStatus = 'ok';
      let detail: string | undefined = 'catalog data, not verified live';
      try {
        const s = await listers.cliStatus(profile);
        if (!s.available) {
          status = 'error';
          detail = s.detail ?? s.reason ?? 'CLI unavailable';
        }
      } catch (err) {
        status = 'error';
        detail = (err as Error).message?.slice(0, 200);
      }
      return { ...base, status, detail, models: annotate(profile.id, profile.transport, known, false) };
    }
    case 'mock':
      return { ...base, status: 'ok', models: annotate(profile.id, profile.transport, ['mock'], true) };
    default:
      return { ...base, status: 'error', detail: `unsupported transport "${profile.transport}"`, models: [] };
  }
}

/** Discover all sources; per-source failures never abort the whole run. */
export async function discoverAll(
  config: WitanConfig,
  listers: TransportListers = defaultListers
): Promise<SourceDiscovery[]> {
  const results: SourceDiscovery[] = [];
  for (const profile of deriveSources(config)) {
    try {
      results.push(await discoverSource(profile, listers));
    } catch (err) {
      results.push({
        source: profile.id,
        transport: profile.transport,
        status: 'error',
        detail: (err as Error).message?.slice(0, 200),
        admitted: false,
        freeTier: profile.freeTier,
        models: [],
      });
    }
  }
  return results;
}

exec
/bin/bash -lc 'cat package.json; cat src/models/models.test.ts' in /home/hatch/workspace/witan
 succeeded in 0ms:
{"bin":{"witan":"./dist/cli.js"},"dependencies":{"@anthropic-ai/sdk":"^0.71.2","@google/generative-ai":"^0.24.1","commander":"^14.0.2","openai":"^6.16.0","yaml":"^2.8.2"},"description":"Many models deliberate, one executes. Model-agnostic multi-model deliberation engine.","devDependencies":{"@types/node":"^25.0.10","tsx":"^4.21.0","typescript":"^5.9.3","vitest":"^4.0.18"},"license":"MIT","name":"witan","scripts":{"build":"tsc","dev":"tsx src/cli.ts","test":"vitest run"},"type":"module","version":"0.3.2"}import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookupCatalog, resolveReasoningEffort, catalogModelsForTransport } from './catalog.js';
import { discoverAll, type TransportListers } from './discovery.js';
import { parseSelections, participantIdFor, buildSave, runModelsCommand, type Selection } from './command.js';
import { editConfigText, writeConfigAtomic, inheritConnection, readRawConfig, type RawConfigFile } from '../config/edit.js';
import { loadConfig, validateConfig } from '../config/loader.js';
import { deliberate } from '../deliberation/protocol.js';
import { MockProvider } from '../providers/mock.js';
import type { WitanConfig } from '../config/types.js';

afterEach(() => vi.restoreAllMocks());

describe('catalog', () => {
  it('distinguishes unknown from unsupported', () => {
    expect(lookupCatalog('openai-compatible', 'no-such-model')).toBeUndefined();
    expect(lookupCatalog('mock', 'mock')?.reasoningEffortOptions).toEqual([]);
  });
  it('lists catalog models per transport', () => {
    expect(catalogModelsForTransport('codex-cli')).toContain('gpt-6.1-sol');
    expect(catalogModelsForTransport('gemini-api')).toContain('gemini-3.8-flash');
    expect(catalogModelsForTransport('claude-code').length).toBeGreaterThan(0);
  });
});

describe('resolveReasoningEffort', () => {
  it('passes a valid native value through unchanged', () => {
    const r = resolveReasoningEffort('codex-cli', 'gpt-6.1-sol', 'xhigh');
    expect(r.state).toBe('ok');
    if (r.state === 'ok') expect(r.effective).toBe('xhigh');
  });
  it('rejects a non-native value with fallback to provider default', () => {
    expect(resolveReasoningEffort('gemini-api', 'gemini-3.8-flash', 'xhigh').state).toBe('invalid');
  });
  it('rejects any value for a verified-unsupported model', () => {
    expect(resolveReasoningEffort('mock', 'mock', 'high').state).toBe('invalid');
  });
  it('keeps but flags values for unknown models', () => {
    expect(resolveReasoningEffort('openai-compatible', 'some-new-model', 'high').state).toBe('unverified');
  });
  it('treats missing value as unset', () => {
    expect(resolveReasoningEffort('mock', 'mock', undefined).state).toBe('unset');
  });
});

describe('load-time effort resolution', () => {
  it('strips an invalid stored effort with a warning instead of crashing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, [
      'version: 1',
      'participants:',
      '  m1: { transport: mock, model: mock, reasoning_effort: bogus }',
      'roles: { deliberators: [m1], decider: m1, summarizer: m1, verifier: m1 }',
      '',
    ].join('\n'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cfg = loadConfig(p);
    expect(cfg.participants.m1.reasoning_effort).toBeUndefined();
    expect(errSpy.mock.calls.flat().join(' ')).toContain('reasoning_effort');
    expect(() => validateConfig(cfg)).not.toThrow();
  });
  it('keeps a valid native effort', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-effort-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, [
      'version: 1',
      'participants:',
      '  g: { transport: codex-cli, model: gpt-6.1-sol, reasoning_effort: xhigh }',
      'roles: { deliberators: [g], decider: g, summarizer: g, verifier: g }',
      '',
    ].join('\n'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(loadConfig(p).participants.g.reasoning_effort).toBe('xhigh');
  });
});

const stubListers = (overrides: Partial<TransportListers> = {}): TransportListers => ({
  openaiCompatible: async () => ({ status: 'ok', models: ['gpt-6.1-sol', 'other-model'] }),
  gemini: async () => ({ status: 'no_auth', detail: 'models list rejected (HTTP 403)' }),
  cliStatus: async () => ({ available: true, detail: 'binary ok' }),
  ...overrides,
});

const twoSourceConfig = (): WitanConfig => ({
  version: 1,
  participants: {
    relay: { transport: 'openai-compatible', api_key: 'sk-test', base_url: 'https://example.invalid/v1' },
    gem: { transport: 'gemini-api', api_key: 'k', model: 'gemini-3.8-flash', free_tier: true, quota_group: 'gem-free' },
  },
  roles: { deliberators: ['relay'], decider: 'relay', summarizer: 'relay', verifier: 'relay' },
});

describe('discovery', () => {
  it('isolates per-source failures and annotates from the catalog', async () => {
    const results = await discoverAll(twoSourceConfig(), stubListers());
    const relay = results.find((r) => r.source === 'relay')!;
    const gem = results.find((r) => r.source === 'gem')!;
    expect(relay.status).toBe('ok');
    expect(relay.models.map((m) => m.model)).toEqual(['gpt-6.1-sol', 'other-model']);
    expect(relay.models[0].catalog?.reasoningEffortOptions).toContain('xhigh');
    expect(relay.models[1].catalog).toBeUndefined(); // unknown, not unsupported
    expect(gem.status).toBe('no_auth');
    expect(gem.models).toEqual([]);
    expect(gem.freeTier).toBe('yes');
  });

  it('falls back to catalog models, marked unverified, when enumeration is unavailable', async () => {
    const listers = stubListers({
      openaiCompatible: async () => ({ status: 'enumeration_unavailable', detail: 'HTTP 404' }),
    });
    const results = await discoverAll(twoSourceConfig(), listers);
    const relay = results.find((r) => r.source === 'relay')!;
    expect(relay.status).toBe('enumeration_unavailable');
    expect(relay.models.length).toBeGreaterThan(0);
    expect(relay.models.every((m) => !m.verified)).toBe(true);
  });

  it('marks CLI transports as not admitted and mock as admitted', async () => {
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        gpt: { transport: 'codex-cli' },
        m: { transport: 'mock' },
      },
      roles: { deliberators: ['m'], decider: 'm', summarizer: 'm', verifier: 'm' },
    };
    const results = await discoverAll(cfg, stubListers());
    expect(results.find((r) => r.source === 'gpt')!.admitted).toBe(false);
    expect(results.find((r) => r.source === 'gpt')!.models.length).toBeGreaterThan(0);
    expect(results.find((r) => r.source === 'm')!.admitted).toBe(true);
  });

  it('distinguishes explicit free_tier false from unset', async () => {
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        a: { transport: 'mock', free_tier: false },
        b: { transport: 'mock' },
      },
      roles: { deliberators: ['a'], decider: 'a', summarizer: 'a', verifier: 'a' },
    };
    const results = await discoverAll(cfg, stubListers());
    expect(results.find((r) => r.source === 'a')!.freeTier).toBe('no');
    expect(results.find((r) => r.source === 'b')!.freeTier).toBe('unknown');
  });
});

describe('selections and participant ids', () => {
  it('parses source/model@effort and deduplicates identical selections', () => {
    expect(parseSelections('relay/gpt-6.1-sol@xhigh, gem/gemini-3.8-flash, relay/gpt-6.1-sol@xhigh')).toEqual([
      { source: 'relay', model: 'gpt-6.1-sol', effort: 'xhigh' },
      { source: 'gem', model: 'gemini-3.8-flash', effort: undefined },
    ]);
  });
  it('rejects conflicting efforts for the same selection', () => {
    expect(() => parseSelections('a/mock@high,a/mock@low')).toThrow(/Conflicting/);
  });
  it('rejects malformed selections', () => {
    expect(() => parseSelections('noslash')).toThrow();
  });
  it('reuses the source id ONLY for its own configured model', () => {
    const raw = { participants: { relay: { transport: 'openai-compatible', model: 'gpt-6.1-sol' } } };
    expect(participantIdFor(raw, { source: 'relay', model: 'gpt-6.1-sol' })).toBe('relay');
    expect(participantIdFor(raw, { source: 'relay', model: 'other-model' })).toBe('relay-other-model');
  });
  it('never reuses the source id when the source has no configured model', () => {
    const raw = { participants: { relay: { transport: 'openai-compatible' } } };
    expect(participantIdFor(raw, { source: 'relay', model: 'm-one' })).toBe('relay-m-one');
    expect(participantIdFor(raw, { source: 'relay', model: 'm-two' })).toBe('relay-m-two');
  });
});

describe('inheritConnection', () => {
  it('copies connection + quota but not system_prompt, and keeps the raw key reference', () => {
    const entry = inheritConnection({
      transport: 'gemini-api',
      api_key: '${GOOGLE_API_KEY}',
      quota: { rpm: 5 },
      quota_group: 'gem-free',
      free_tier: true,
      system_prompt: 'be nice',
    });
    expect(entry.api_key).toBe('${GOOGLE_API_KEY}');
    expect(entry.quota_group).toBe('gem-free');
    expect(entry.system_prompt).toBeUndefined();
  });
});

const SAMPLE = `# my witan config — hand-edited, keep my comments
version: 1
participants:
  relay:
    transport: openai-compatible
    base_url: https://example.invalid/v1
    api_key: \${MY_KEY}
    model: gpt-6.1-sol
  m1: { transport: mock }
roles:
  deliberators: [m1]
  decider: m1
  summarizer: m1
  verifier: m1
deliberation: { max_rounds: 2 }
`;

describe('source-level config editing (splice-based)', () => {
  it('adds a participant without expanding env refs, dropping comments, or touching other sections', () => {
    const out = editConfigText(SAMPLE, {
      newParticipants: {
        'relay-other-model': { transport: 'openai-compatible', base_url: 'https://example.invalid/v1', api_key: '${MY_KEY}', model: 'other-model' },
      },
    });
    expect(out).toContain('${MY_KEY}');
    expect(out).not.toMatch(/api_key: (?!['"]?\$\{)/m); // every api_key stays a reference
    expect(out).toContain('# my witan config');
    // Untouched sections are byte-identical.
    const head = SAMPLE.slice(0, SAMPLE.indexOf('participants:'));
    expect(out.startsWith(head)).toBe(true);
    const tail = SAMPLE.slice(SAMPLE.indexOf('roles:'));
    expect(out.endsWith(tail)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, out);
    const loaded = loadConfig(p);
    expect(loaded.participants['relay-other-model'].model).toBe('other-model');
  });

  it('patches only the named fields and preserves system_prompt byte-for-byte', () => {
    const withPrompt = SAMPLE.replace(
      '  m1: { transport: mock }',
      '  m1:\n    transport: mock\n    model: mock\n    system_prompt: "keep me exactly"\n    reasoning_effort: high'
    );
    const out = editConfigText(withPrompt, {
      patchParticipants: { m1: { reasoning_effort: null } },
    });
    expect(out).toContain('system_prompt: "keep me exactly"');
    expect(out).not.toContain('reasoning_effort');
    expect(out).toContain('transport: mock');
    const out2 = editConfigText(withPrompt, {
      patchParticipants: { m1: { model: 'mock', reasoning_effort: 'low' } },
    });
    // mock catalog says unsupported, but edit layer is dumb transport: value replaced in place
    expect(out2).toContain('reasoning_effort: low');
    expect(out2).toContain('system_prompt: "keep me exactly"');
  });

  it('replaces roles and validates; invalid edits leave the file byte-identical', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, SAMPLE);
    const out = editConfigText(SAMPLE, {
      roles: { deliberators: ['relay', 'm1'], decider: 'relay', summarizer: 'm1', verifier: 'm1' },
    });
    writeConfigAtomic(p, out);
    const loaded = loadConfig(p);
    expect(loaded.roles.deliberators).toEqual(['relay', 'm1']);
    expect(() => validateConfig(loaded)).not.toThrow();

    const bad = editConfigText(SAMPLE, {
      roles: { deliberators: ['ghost'], decider: 'ghost', summarizer: 'ghost', verifier: 'ghost' },
    });
    expect(() => writeConfigAtomic(p, bad)).toThrow();
    expect(readFileSync(p, 'utf-8')).toBe(out);
    expect(existsSync(`${p}.tmp-${process.pid}`)).toBe(false);
  });

  it('readRawConfig returns unexpanded participants', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, SAMPLE);
    const rawFile = readRawConfig(p);
    const relay = (rawFile.raw.participants as Record<string, { api_key?: string }>).relay;
    expect(relay.api_key).toBe('${MY_KEY}');
  });
});

function rawFileOf(text: string): RawConfigFile {
  const dir = mkdtempSync(join(tmpdir(), 'witan-save-'));
  const p = join(dir, 'config.yaml');
  writeFileSync(p, text);
  return readRawConfig(p);
}

describe('buildSave', () => {
  it('rejects a derived id that is already occupied by a different connection', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  a: { transport: mock, model: old }',
      '  a-mock: { transport: codex-cli, model: gpt-6.1-sol }',
      'roles: { deliberators: [a], decider: a, summarizer: a, verifier: a }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers());
    const selections: Selection[] = [
      { source: 'a', model: 'mock' },            // -> id "a-mock", already the codex-cli entry
      { source: 'a-mock', model: 'gpt-6.1-sol' }, // -> id "a-mock" (its own model)
    ];
    expect(() => buildSave(rawFile, discoveries, selections, true, cfg)).toThrow(/already exists with a different connection/);
  });

  it('rejects two selections in one batch that derive the same id', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  s1: { transport: mock, model: x }',
      '  s1-mock: { transport: mock, model: mock }',
      'roles: { deliberators: [s1], decider: s1, summarizer: s1, verifier: s1 }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers());
    // s1/mock derives the new id "s1-mock"; s1-mock/mock IS "s1-mock" (its own model).
    expect(() => buildSave(rawFile, discoveries, [
      { source: 's1', model: 'mock' },
      { source: 's1-mock', model: 'mock' },
    ], false, cfg)).toThrow(/collision/);
  });

  it('does not collapse two models from a model-less source; inherits quota_group', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  relay: { transport: openai-compatible, api_key: k, quota_group: acct-1 }',
      'roles: { deliberators: [relay], decider: relay, summarizer: relay, verifier: relay }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers({
      openaiCompatible: async () => ({ status: 'ok', models: ['m-one', 'm-two'] }),
    }));
    const plan = buildSave(rawFile, discoveries, [
      { source: 'relay', model: 'm-one' },
      { source: 'relay', model: 'm-two' },
    ], false, cfg);
    expect(Object.keys(plan.newParticipants).sort()).toEqual(['relay-m-one', 'relay-m-two']);
    expect(plan.newParticipants['relay-m-one'].quota_group).toBe('acct-1');
    expect(plan.newParticipants['relay-m-two'].quota_group).toBe('acct-1');
  });

  it('refuses activation of a CLI participant but allows saving it as a candidate', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  gpt: { transport: codex-cli }',
      'roles: { deliberators: [gpt], decider: gpt, summarizer: gpt, verifier: gpt }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers());
    const sel: Selection[] = [{ source: 'gpt', model: 'gpt-6.1-sol' }];
    expect(() => buildSave(rawFile, discoveries, sel, true, cfg)).toThrow(/Activation refused/);
    const plan = buildSave(rawFile, discoveries, sel, false, cfg);
    expect(plan.savedIds).toEqual(['gpt-gpt-6.1-sol']);
    expect(plan.roles).toBeUndefined();
  });

  it('same model under two different sources stays two participants (acceptance 7)', async () => {
    const text = [
      'version: 1',
      'participants:',
      '  one: { transport: openai-compatible, api_key: k1, base_url: https://a.invalid/v1, quota_group: acct-a }',
      '  two: { transport: openai-compatible, api_key: k2, base_url: https://b.invalid/v1, quota_group: acct-b }',
      'roles: { deliberators: [one], decider: one, summarizer: one, verifier: one }',
      '',
    ].join('\n');
    const rawFile = rawFileOf(text);
    const cfg = loadConfig(rawFile.path);
    const discoveries = await discoverAll(cfg, stubListers({
      openaiCompatible: async () => ({ status: 'ok', models: ['shared-model'] }),
    }));
    const plan = buildSave(rawFile, discoveries, [
      { source: 'one', model: 'shared-model' },
      { source: 'two', model: 'shared-model' },
    ], true, cfg);
    expect(plan.savedIds.sort()).toEqual(['one-shared-model', 'two-shared-model']);
    expect(plan.newParticipants['one-shared-model'].quota_group).toBe('acct-a');
    expect(plan.newParticipants['two-shared-model'].quota_group).toBe('acct-b');
    expect(plan.roles?.deliberators.sort()).toEqual(['one-shared-model', 'two-shared-model']);
  });
});

describe('runModelsCommand integration', () => {
  it('save + activate writes roles, and deliberate runs the saved set to completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-cmd-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, [
      'version: 1',
      'participants:',
      '  srcA: { transport: mock }',
      '  srcB: { transport: mock }',
      'roles: { deliberators: [srcA], decider: srcA, summarizer: srcA, verifier: srcA }',
      'deliberation: { max_rounds: 1 }',
      '',
    ].join('\n'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runModelsCommand({ config: p, models: 'srcA/mock,srcB/mock', activate: true });
    logSpy.mockRestore();

    const cfg = loadConfig(p);
    expect(Object.keys(cfg.participants)).toContain('srcA-mock');
    expect(Object.keys(cfg.participants)).toContain('srcB-mock');
    expect(cfg.roles.deliberators.sort()).toEqual(['srcA-mock', 'srcB-mock']);

    const fenced = (v: unknown) => '```json\n' + JSON.stringify(v) + '\n```';
    const action = { title: 'Implement', detail: 'Make the change', owner: 'executor', verification: 'Run the check' };
    const result = await deliberate('test topic', cfg, {
      createProvider: (id) => new MockProvider(id, {
        replies: (_call: number, _msgs: unknown, systemPrompt?: string) => {
          if (systemPrompt?.includes('approved_actions')) {
            return fenced({ conclusion: 'Decision conclusion', confidence: 'high', dissent: [], approved_actions: [action] });
          }
          if (systemPrompt?.includes('"passed"')) {
            return fenced({ passed: true, issues: [], corrected_summary: '' });
          }
          if (systemPrompt?.includes('candidates')) {
            return fenced({ conclusion: 'Summary conclusion', candidates: [] });
          }
          return 'argument text';
        },
      }),
    });
    expect(result.status).toBe('completed');
    expect(result.participants.sort()).toEqual(expect.arrayContaining(['srcA-mock', 'srcB-mock']));
  });
});

codex
The admission and load-time effort fixes look sound. I’m checking YAML boundary cases and collisions across separate saves; the new tests don’t cover those paths. I also read the cloud-runtime skill; its status tool isn’t available, and this review needs no network access.
exec
/bin/bash -lc "node --import tsx --input-type=module <<'JS'
import {editConfigText} from './src/config/edit.ts';
import {parse} from 'yaml';
const cases = [
['block scalar replacement','participants:\\n  a:\\n    transport: mock\\n    model: |-\\n      old\\n    system_prompt: keep\\n',{patchParticipants:{a:{model:'new'}}}],
['remove comment','participants:\\n  a:\\n    transport: mock\\n    reasoning_effort: high # hi\\n    model: mock\\n',{patchParticipants:{a:{reasoning_effort:null}}}],
['flow whitespace comma','participants: {a: {reasoning_effort: high , transport: mock}}\\n',{patchParticipants:{a:{reasoning_effort:null}}}],
['missing roles','participants: {a: {transport: mock}}\\n',{roles:{deliberators:['a'],decider:'a',summarizer:'a',verifier:'a'}}],
['patch and append same boundary','participants:\\n  a:\\n    transport: mock\\nroles: {deliberators: [a], decider: a, summarizer: a, verifier: a}\\n',{patchParticipants:{a:{model:'mock',reasoning_effort:'high'}},newParticipants:{b:{transport:'mock'}}}],
['flow trailing comma','participants: {a: {transport: mock,},}\\n',{patchParticipants:{a:{model:'mock'}},newParticipants:{b:{transport:'mock'}}}],
];
for(const [name,s,e] of cases){console.log(name);try{let out=editConfigText(s,e);console.log(out);console.log(JSON.stringify(parse(out)));}catch(e){console.log(e.message)}}
JS" in /home/hatch/workspace/witan
 succeeded in 1253ms:
block scalar replacement
participants:
  a:
    transport: mock
    model: new    system_prompt: keep

Nested mappings are not allowed in compact mappings at line 4, column 12:

    model: new    system_prompt: keep
           ^

remove comment
participants:
  a:
    transport: mock
 # hi
    model: mock

{"participants":{"a":{"transport":"mock","model":"mock"}}}
flow whitespace comma
participants: {a: { , transport: mock}}

Unexpected , in flow map at line 1, column 21:

participants: {a: { , transport: mock}}
                    ^

missing roles
participants: {a: {transport: mock}}
roles:
deliberators:
  - a
decider: a
summarizer: a
verifier: a

{"participants":{"a":{"transport":"mock"}},"roles":null,"deliberators":["a"],"decider":"a","summarizer":"a","verifier":"a"}
patch and append same boundary
participants:
  a:
    transport: mock
  b:
    transport: mock
    reasoning_effort: high
    model: mock
roles: {deliberators: [a], decider: a, summarizer: a, verifier: a}

{"participants":{"a":{"transport":"mock"},"b":{"transport":"mock","reasoning_effort":"high","model":"mock"}},"roles":{"deliberators":["a"],"decider":"a","summarizer":"a","verifier":"a"}}
flow trailing comma
participants: {a: {transport: mock,, model: mock},, b: { transport: mock }}

Unexpected , in flow map at line 1, column 36:

participants: {a: {transport: mock,, model: mock},, b: { transport: mock }}
                                   ^


exec
/bin/bash -lc "rg -n 'exit|all.*fail|reasoning_effort|JSON' docs/*/*models*; git show --stat HEAD; nl -ba src/config/edit.ts | sed -n '145,270p'; nl -ba src/models/command.ts | sed -n '130,175p'" in /home/hatch/workspace/witan
 succeeded in 325ms:
28:- 模型能力目录：随包元数据，标注原生 `reasoning_effort` 选项等；只做**标注富化**，不是白名单
37:- `reasoning_effort` 的**运行时请求编码**（把档位真正发给各 provider）：属于路线图「思考强度」本项，本 spec 只做发现展示、配置字段、存储与校验；CLI 须如实标注该预设在运行时编码落地前不生效
58:- 字段：`reasoning_effort_options`（原生档位列表，如 GPT 的 low/medium/high/xhigh/max/ultra、Gemini 的三档；不支持则为空，**未知则标 unknown，与「不支持」区分**）、`free_tier`（按 source/账号维度判断：yes/no/unknown，模型本身不单独决定免费与否）
69:- participant 新增可选字段 `reasoning_effort`；交互选择时展示该模型目录中的原生选项供选档，存**原生值**（如 `xhigh`），不做归一化映射
93:5. 目录内模型的原生 `reasoning_effort` 选项在输出中可见；存入无效档位时加载给出告警 + 回落，不崩溃；目录外模型显示 unknown 而非「不支持」
101:- 配置写入为**源码范围拼接**（按 YAML 节点 range 定点修改）：未触及段落逐字节保留；已存在 participant 只 patch `model`/`reasoning_effort` 字段（`system_prompt` 等无关字段不动）；档位在加载时统一校验，无效值告警并从生效配置剔除、不回写文件（实现评审 P1-3/P2-4/P2-5）。
114:                 "reasoning_effort_options": ["low", "medium", "high", "xhigh", "max", "ultra"],
123:`reasoning_effort_options` 为 `null` 表示目录未知（≠ 不支持），`[]` 表示已核实不支持。`saved`/`roles`/`warnings` 仅在发生保存时出现。
125:- `reasoning_effort` 目前仅存储为预设：运行时请求编码按路线图单独立项，命令在存入档位时会明确提示这一点。
commit ae6e482308bb8c803cddb834e6ec08844094c165
Author: xiao-do <xiao-do@local>
Date:   Wed Oct 21 20:02:28 2026 +0800

    fix: address astra implementation review (3 P1 / 5 P2 / 1 P3)
    
    - P1-1/P1-2: participant-id derivation can no longer collapse or bypass
      admission — source id reused only for the source's own model, batch
      collisions and occupied-id connection mismatches are hard errors,
      admission judged on final entries
    - P1-3: reasoning_effort resolved at load time (warn + strip invalid
      from the effective config, never crash, file untouched)
    - P2-4: existing participants are patched field-by-field; unrelated
      fields (system_prompt, existing effort) are preserved
    - P2-5: config edits are YAML source-range splices; untouched sections
      stay byte-identical
    - P2-6: bare 'witan models' is read-only again; interactivity requires
      --interactive
    - P2-7: Gemini discovery paginates and falls back to catalog on
      404/405; claude-code catalog entries added; exit code derives from
      per-source statuses; save mode still reports failed sources
    - P2-8: integration tests cover save->activate->deliberate, collision,
      quota inheritance, two-account same-model, load-time effort
    - P3-9: reasoning_effort labeling, storage-only disclosure, JSON schema
      documented in the spec, free_tier yes/no/unknown

 dist/cli.js                 |   1 +
 dist/config/edit.d.ts       |  17 ++-
 dist/config/edit.js         | 181 +++++++++++++++++++++++--
 dist/config/loader.js       |  27 +++-
 dist/models/catalog.js      |   8 ++
 dist/models/command.d.ts    |  25 +++-
 dist/models/command.js      | 284 +++++++++++++++++++++++++--------------
 dist/models/discovery.d.ts  |   2 +-
 dist/models/discovery.js    |  53 ++++++--
 dist/providers/mock.d.ts    |   2 +-
 dist/providers/mock.js      |   2 +-
 docs/guides/witan-models.md |  31 ++++-
 src/cli.ts                  |   1 +
 src/config/edit.ts          | 198 +++++++++++++++++++++++++---
 src/config/loader.ts        |  25 +++-
 src/models/catalog.ts       |   8 ++
 src/models/command.ts       | 315 ++++++++++++++++++++++++++++----------------
 src/models/discovery.ts     |  51 ++++---
 src/models/models.test.ts   | 286 ++++++++++++++++++++++++++++++++++++----
 src/providers/mock.ts       |   4 +-
 20 files changed, 1203 insertions(+), 318 deletions(-)
   145	      if (!pair) throw new Error(`Cannot patch unknown participant "${id}"`);
   146	      const entryNode = pair.value as YAMLMap;
   147	      if (!isMap(entryNode)) throw new Error(`Participant "${id}" is not a mapping; refusing to edit`);
   148	      const keyIndent = entryNode.items.length > 0 ? indentAt(text, rangeOf(entryNode.items[0].key)[0]) : firstKeyIndent + 2;
   149	      const setField = (field: string, value: string | null) => {
   150	        const fp = findPair(entryNode, field);
   151	        if (value === null) {
   152	          if (!fp) return;
   153	          const [ks] = rangeOf(fp.key);
   154	          const [, ve] = rangeOf(fp.value);
   155	          if (entryNode.flow) {
   156	            // Remove "key: value" plus one separating comma.
   157	            const after = text.slice(ve, entryNode.range?.[1] ?? ve);
   158	            const commaAfter = after.startsWith(',');
   159	            if (commaAfter) splices.push({ start: ks, end: ve + 1, text: '' });
   160	            else {
   161	              const before = text.slice(entryNode.range?.[0] ?? ks, ks);
   162	              const commaBefore = before.lastIndexOf(',');
   163	              splices.push({ start: commaBefore >= 0 ? (entryNode.range?.[0] ?? ks) + commaBefore : ks, end: ve, text: '' });
   164	            }
   165	          } else {
   166	            const from = lineStart(text, ks);
   167	            let to = ve;
   168	            if (text[to] === '\n') to += 1; // newline outside the value range: consume it
   169	            splices.push({ start: from, end: to, text: '' });
   170	          }
   171	          return;
   172	        }
   173	        if (fp) {
   174	          const [vs, ve] = rangeOf(fp.value);
   175	          splices.push({ start: vs, end: ve, text: scalarText(value) });
   176	        } else if (entryNode.flow) {
   177	          const [, ve] = rangeOf(entryNode);
   178	          splices.push({ start: ve - 1, end: ve - 1, text: `, ${field}: ${scalarText(value)}` });
   179	        } else {
   180	          const [, ve] = rangeOf(entryNode);
   181	          splices.push(insertLinesAt(text, ve, `${' '.repeat(keyIndent)}${field}: ${scalarText(value)}`));
   182	        }
   183	      };
   184	      if (patch.model !== undefined) setField('model', patch.model);
   185	      if (patch.reasoning_effort !== undefined) setField('reasoning_effort', patch.reasoning_effort);
   186	    }
   187	
   188	    // --- new entries ---
   189	    if (newEntries.length > 0) {
   190	      if (pm.flow) {
   191	        const [, ve] = rangeOf(pm);
   192	        const inner = newEntries
   193	          .map(([id, e]) => `${scalarText(id)}: ${stringify(e, { collectionStyle: 'flow' }).replace(/\n$/, '')}`)
   194	          .join(', ');
   195	        splices.push({ start: ve - 1, end: ve - 1, text: pm.items.length > 0 ? `, ${inner}` : inner });
   196	      } else if (pm.items.length === 0) {
   197	        const [vs, ve] = rangeOf(pm);
   198	        const body = newEntries.map(([id, e]) => blockEntry(id, e, firstKeyIndent)).join('\n');
   199	        splices.push({ start: vs, end: replaceEnd(text, vs, ve), text: `\n${body}` });
   200	      } else {
   201	        const [, ve] = rangeOf(pm);
   202	        const body = newEntries.map(([id, e]) => blockEntry(id, e, firstKeyIndent)).join('\n');
   203	        splices.push(insertLinesAt(text, ve, body));
   204	      }
   205	    }
   206	  } else if (newEntries.length > 0 || patches.length > 0) {
   207	    if (patches.length > 0) throw new Error('Cannot patch participants: no participants section');
   208	    const body = newEntries.map(([id, e]) => blockEntry(id, e, 2)).join('\n');
   209	    appends.push(`participants:\n${body}`);
   210	  }
   211	
   212	  // --- roles replacement ---
   213	  if (edits.roles) {
   214	    const rolesNode = doc.getIn(['roles'], true) as YAMLMap | undefined;
   215	    if (rolesNode && isMap(rolesNode)) {
   216	      const [vs, ve] = rangeOf(rolesNode);
   217	      if (rolesNode.flow) {
   218	        splices.push({ start: vs, end: ve, text: stringify(edits.roles, { collectionStyle: 'flow' }).replace(/\n$/, '') });
   219	      } else {
   220	        const keyIndent = rolesNode.items.length > 0 ? indentAt(text, rangeOf(rolesNode.items[0].key)[0]) : 2;
   221	        const body = stringify(edits.roles).replace(/\n$/, '');
   222	        const indented = body.split('\n').map((l, i) => (i === 0 ? l : ' '.repeat(keyIndent) + l)).join('\n');
   223	        splices.push({ start: vs, end: replaceEnd(text, vs, ve), text: indented });
   224	      }
   225	    } else if (rolesNode !== undefined) {
   226	      throw new Error('roles section is not a mapping; refusing to edit');
   227	    } else {
   228	      const body = stringify(edits.roles).replace(/\n$/, '');
   229	      appends.push(`roles:\n${body}`);
   230	    }
   231	  }
   232	
   233	  splices.sort((a, b) => b.start - a.start);
   234	  let out = text;
   235	  for (const s of splices) {
   236	    out = out.slice(0, s.start) + s.text + out.slice(s.end);
   237	  }
   238	  if (appends.length > 0) {
   239	    if (!out.endsWith('\n')) out += '\n';
   240	    out += appends.join('\n') + '\n';
   241	  }
   242	  return out;
   243	}
   244	
   245	/** Parse edited text the way loadConfig would and run full validation. */
   246	export function validateEditedText(text: string): void {
   247	  const raw = parse(text) as unknown;
   248	  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
   249	    throw new Error('Edited config is not a mapping');
   250	  }
   251	  const expanded = expandEnv(structuredClone(raw)) as WitanConfig;
   252	  // loadConfig merges DEFAULT_CONFIG for absent top-level sections; mirror
   253	  // that here so validation judges the same effective config.
   254	  const merged = { ...structuredClone(DEFAULT_CONFIG), ...expanded } as WitanConfig;
   255	  validateConfig(merged);
   256	}
   257	
   258	/** Validate-then-atomically-write. On any failure the original is untouched. */
   259	export function writeConfigAtomic(path: string, newText: string): void {
   260	  validateEditedText(newText);
   261	  const tmp = `${path}.tmp-${process.pid}`;
   262	  try {
   263	    writeFileSync(tmp, newText, 'utf-8');
   264	    renameSync(tmp, path);
   265	  } catch (err) {
   266	    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
   267	    throw err;
   268	  }
   269	}
   130	    // Validate the requested effort against the catalog up front.
   131	    let effortToStore: string | undefined;
   132	    let effortInvalid = false;
   133	    if (sel.effort !== undefined) {
   134	      const resolution = resolveReasoningEffort(sourceRaw.transport, sel.model, sel.effort);
   135	      if (resolution.state === 'invalid') {
   136	        warnings.push(`${id}: ${resolution.warning} (not stored)`);
   137	        effortInvalid = true;
   138	      } else {
   139	        if (resolution.state === 'unverified') warnings.push(`${id}: ${resolution.warning}`);
   140	        effortToStore = sel.effort;
   141	      }
   142	    }
   143	
   144	    const existing = rawParticipant(rawFile.raw, id);
   145	    if (existing) {
   146	      // Patch path: the existing entry must be the same connection,
   147	      // otherwise this id belongs to a different account — refuse.
   148	      if (!sameConnection(existing, sourceRaw)) {
   149	        throw new Error(
   150	          `Participant "${id}" already exists with a different connection (transport/endpoint/credentials) ` +
   151	          `than source "${sel.source}". Rename it manually before saving.`
   152	        );
   153	      }
   154	      const patch: ParticipantPatch = {};
   155	      if (existing.model !== sel.model) patch.model = sel.model;
   156	      if (effortToStore !== undefined) patch.reasoning_effort = effortToStore;
   157	      else if (effortInvalid && existing.reasoning_effort !== undefined) patch.reasoning_effort = null;
   158	      if (Object.keys(patch).length > 0) patchParticipants[id] = patch;
   159	      finalTransports.set(id, existing.transport);
   160	    } else {
   161	      const entry = inheritConnection(sourceRaw);
   162	      entry.model = sel.model;
   163	      if (effortToStore !== undefined) entry.reasoning_effort = effortToStore;
   164	      newParticipants[id] = entry;
   165	      finalTransports.set(id, entry.transport);
   166	    }
   167	  }
   168	
   169	  let roles: RolesConfig | undefined;
   170	  if (activate) {
   171	    const blocked = savedIds.filter((id) => {
   172	      const transport = finalTransports.get(id);
   173	      return !transport || !transportAdmitted({ id, transport, freeTier: 'unknown' });
   174	    });
   175	    if (blocked.length > 0) {

exec
/bin/bash -lc "sed -n '40,100p' docs/guides/witan-models.md; node --import tsx --input-type=module <<'JS'
import {buildSave} from './src/models/command.ts';
import {editConfigText,validateEditedText} from './src/config/edit.ts';
import {parse} from 'yaml';
const text = "'`version: 1
participants:
  s:
    transport: openai-compatible
    api_key: k
    model: gpt-6.1-sol
roles: {deliberators: [s], decider: s, summarizer: s, verifier: s}
`;
const raw=parse(text);
const discoveries=[{source:'"'s',transport:'openai-compatible',status:'ok',admitted:true,freeTier:'unknown',models:['gpt-6.1-sol','other','a/b','a-b'].map(model=>({source:'s',model,verified:true}))}];
const plan=buildSave({path:'unused',text,raw},discoveries,[{source:'s',model:'gpt-6.1-sol',effort:'high'},{source:'s',model:'other'}],false,raw);
const out=editConfigText(text,plan);validateEditedText(out);console.log('VALIDATED wrong-target edit:',out);
raw.participants['s-a-b']={transport:'openai-compatible',api_key:'k',model:'a/b'};
console.log('collision plan:',buildSave({path:'unused',text,raw},discoveries,[{source:'s',model:'a-b'}],false,raw));
JS" in /home/hatch/workspace/witan
 succeeded in 1420ms:
## 设计

### 发现层（R1 P2-6 重写）

每个 transport 实现统一的发现接口，返回**带类型的结果**，按 source 隔离失败（一家失败不影响其他家）：

结果状态：`ok`（枚举成功）/ `no_auth`（如 Gemini 403、OpenAI 401）/ `enumeration_unavailable`（403/404/405 等枚举不可用，回落目录已知模型并标注「未实时验证」）/ `error`（网络/超时，带原因）。发现全程**零生成调用**，不消耗生成配额。枚举成功 ≠ 可生成，输出中分开标注。

| transport | 发现方式 |
| --- | --- |
| `openai-compatible` | `GET /models` |
| `gemini-api` | SDK models-list（REST，不走生成 ping） |
| `codex-cli` / `claude-code` | 无可靠枚举接口：用能力目录列出已知模型，标注「目录数据，未实时验证」 |
| `mock` | 固定列表，离线测试用 |

### 模型能力目录（R1 P3-9 修正）

- 位置：随包静态数据（如 `src/models/catalog.ts`），按 `transport + model id` 索引
- 字段：`reasoning_effort_options`（原生档位列表，如 GPT 的 low/medium/high/xhigh/max/ultra、Gemini 的三档；不支持则为空，**未知则标 unknown，与「不支持」区分**）、`free_tier`（按 source/账号维度判断：yes/no/unknown，模型本身不单独决定免费与否）
- 发现结果 = 实时枚举结果 **∪** 目录标注富化；枚举到目录外的新模型照常列出，只是无标注

### 保存候选与激活（R1 P1-2、P2-7 重写）

1. **保存**：选中的候选写为 participant 条目，继承 source 的连接设置（endpoint + 凭据引用，**不展开**）与 `quota_group`；同名/别名冲突按「source 名 + 模型」复合 id 消解（如 `gpt-main/gpt-6.1-sol`），保证选择 id 无歧义（R1 P1-1）。
2. **激活**：显式动作（交互确认或 `--activate`）。激活必须：更新 `roles.deliberators`、解析齐全部必需角色（decider/summarizer/verifier 的指派或沿用）、对**完整配置**做一次校验，通过才落盘。
3. **准入**：未通过零工具准入的 participant（如 CLI transport）**可以保存为候选，但禁止激活**到任何角色；交互与非交互路径行为一致，并有测试断言 v1/v2 绝不经被禁 transport 生成。

### 思考强度（配置侧）

- participant 新增可选字段 `reasoning_effort`；交互选择时展示该模型目录中的原生选项供选档，存**原生值**（如 `xhigh`），不做归一化映射
- 配置加载/切换模型时校验档位是否在原生选项内；无效则告警 + 回落该模型默认档，不硬传、不静默
- 与协议开销参数 `effort`（轮数）在命名与输出上明确区分

### 配置写入（R1 P1-4 重写）

- 编辑**原始 YAML 源文件**（文本/AST 级），不序列化 `loadConfig()` 的展开结果——`${ENV_VAR}` 引用、注释、未涉及字段**逐字节保留**
- 写入流程：内存中完成修改 → 全量校验 → 临时文件 + 原子替换；失败/取消时原文件完好无损
- 支持 `-c/--config <path>` 指定配置文件（与 deliberate/doctor 一致）

### CLI 行为（R1 P2-8 补齐）

- 默认（无写参数）= **只读列表模式**：只列出，不写配置
- 交互多选需 TTY；非 TTY 且未给 `--models` 时只列表并以明确提示退出
- `--models <source/model,...>` 非交互保存；`--activate` 随附激活
- `--json` 输出机器可读结果（结构在实现时定版并写入 guide）
- 退出码：全部 source 失败 = 非零；部分失败 = 零但输出标注

## 验收标准

1. 配置两个 API source（openai-compatible + gemini-api）时无报错列出两家模型；一家 `no_auth` 时明确标注且另一家不受影响；发现过程零生成调用
2. 保存 ≥2 个候选后，激活更新 `roles.deliberators` 为所选集合；用带脚本化结构回复的测试夹具（非普通 mock 固定文本）验证 `deliberate` 以**实际被调用的 participant id** 跑完一轮
3. 配置写入前后 diff 只包含目标 participants/roles；`${ENV_VAR}` 引用保持未展开原文；写入失败或中途取消时原文件字节不变
4. 新 participant 继承 source 的 `quota_group`；两个同源别名共享较严的限额（沿用现有调度器语义测试）
5. 目录内模型的原生 `reasoning_effort` 选项在输出中可见；存入无效档位时加载给出告警 + 回落，不崩溃；目录外模型显示 unknown 而非「不支持」
6. 未准入 participant 可保存、激活被拒（交互/非交互一致），且有断言其不产生任何生成调用
7. 同一 model id 出现在两个不同 source（不同 endpoint/账号）时，选择 id 无歧义、可分别保存与激活
8. 离线回归：mock transport 全流程可测；新增单测覆盖目录富化、配置源级写入、档位校验、准入拒绝、配额继承

## 实现说明（v0.4 落地）

- 代码：`src/models/{catalog,discovery,command}.ts`、`src/config/edit.ts`；CLI 为 `witan models [--json] [--interactive] [--models <source>/<model>[@<effort>],...] [--activate]`。默认只读列表，写操作必须显式给 `--models` 或 `--interactive`（实现评审 P2-6）。
VALIDATED wrong-target edit: version: 1
participants:
  s:
    transport: openai-compatible
    api_key: k
    model: gpt-6.1-sol
  s-other:
    transport: openai-compatible
    api_key: k
    model: other
    reasoning_effort: high
roles: {deliberators: [s], decider: s, summarizer: s, verifier: s}

collision plan: {
  newParticipants: {},
  patchParticipants: { 's-a-b': { model: 'a-b' } },
  roles: undefined,
  savedIds: [ 's-a-b' ],
  warnings: []
}

codex
R1 verdicts:

| Finding | Verdict | Evidence |
|---|---|---|
| P1-1 ID collapse | **Not closed** | Batch collisions rejected; collisions across separate saves still overwrite models. |
| P1-2 Admission bypass | **Closed** | Connection mismatches rejected; admission checks final transports. |
| P1-3 Load-time effort | **Closed** | Invalid string values warn and are stripped; unknown values warn and remain; file untouched. |
| P2-4 Preserve participant fields | **Closed** | `buildSave` patches named fields and preserves unrelated settings. |
| P2-5 Source-preserving edits | **Not closed** | Splice boundary bugs can misdirect fields or produce invalid YAML. |
| P2-6 Read-only default | **Closed** | Prompts require explicit `--interactive`. |
| P2-7 Discovery/reporting | **Not closed** | Fallback, catalog, reporting and status-based exit rule fixed; pagination silently truncates after five pages. |
| P2-8 Integration coverage | **Closed** | Listed scenarios covered, though splice edge cases remain untested. |
| P3-9 Labels/disclosure/schema | **Closed** | Implemented and documented. |

New/remaining findings, prioritized:

- **P1 — Field insertion targets the wrong participant.** [edit.ts:233](/home/hatch/workspace/witan/src/config/edit.ts:233): patching the last block participant and appending a participant creates insertions at the same offset. Applying them reverses their intended order. Reproduced saving `s/gpt-6.1-sol@high,s/other`: `high` lands on `s-other`, and **validation passes**. Fix: coalesce same-offset insertions in explicit structural order, with existing-entry fields before new sibling entries.

- **P1 — Separate saves silently overwrite colliding models.** [command.ts:144](/home/hatch/workspace/witan/src/models/command.ts:144): after saving `s/a/b` as `s-a-b`, saving `s/a-b` passes `sameConnection` and replaces its model, potentially changing an active participant without activation. Fix: reject occupied derived IDs whose model differs, or generate collision-free IDs.

- **P2 — Block-scalar replacement consumes the required newline.** [edit.ts:175](/home/hatch/workspace/witan/src/config/edit.ts:175): replacing `model: |-\n      old\n` produces `model: new    system_prompt: keep`. Saving fails validation. Fix: preserve the block scalar’s terminating line break when replacing it with an inline scalar.

- **P2 — Flow-map punctuation handling rejects valid inputs.** [edit.ts:157](/home/hatch/workspace/witan/src/config/edit.ts:157), [edit.ts:178](/home/hatch/workspace/witan/src/config/edit.ts:178), [edit.ts:195](/home/hatch/workspace/witan/src/config/edit.ts:195): removing `reasoning_effort: high , transport: mock` leaves a leading comma; insertion into maps with trailing commas produces `,,`. Fix: locate separator tokens through whitespace/comments and account for existing trailing commas.

- **P2 — Adding an absent roles section emits unindented children.** [edit.ts:229](/home/hatch/workspace/witan/src/config/edit.ts:229): output parses as `roles: null` with role fields at the document root; activation fails validation. Fix: indent the serialized role body, or serialize `{ roles: edits.roles }`.

- **P2 — Gemini pagination reports incomplete results as successful.** [discovery.ts:111](/home/hatch/workspace/witan/src/models/discovery.ts:111): a fifth response containing `nextPageToken` still returns `ok`, omitting subsequent models. Fix: exhaust pagination with repeated-token protection, or explicitly report truncation when a safety bound is reached.

Confirmed splice and collision failures with in-memory reproductions. No files modified.
tokens used
37,676
R1 verdicts:

| Finding | Verdict | Evidence |
|---|---|---|
| P1-1 ID collapse | **Not closed** | Batch collisions rejected; collisions across separate saves still overwrite models. |
| P1-2 Admission bypass | **Closed** | Connection mismatches rejected; admission checks final transports. |
| P1-3 Load-time effort | **Closed** | Invalid string values warn and are stripped; unknown values warn and remain; file untouched. |
| P2-4 Preserve participant fields | **Closed** | `buildSave` patches named fields and preserves unrelated settings. |
| P2-5 Source-preserving edits | **Not closed** | Splice boundary bugs can misdirect fields or produce invalid YAML. |
| P2-6 Read-only default | **Closed** | Prompts require explicit `--interactive`. |
| P2-7 Discovery/reporting | **Not closed** | Fallback, catalog, reporting and status-based exit rule fixed; pagination silently truncates after five pages. |
| P2-8 Integration coverage | **Closed** | Listed scenarios covered, though splice edge cases remain untested. |
| P3-9 Labels/disclosure/schema | **Closed** | Implemented and documented. |

New/remaining findings, prioritized:

- **P1 — Field insertion targets the wrong participant.** [edit.ts:233](/home/hatch/workspace/witan/src/config/edit.ts:233): patching the last block participant and appending a participant creates insertions at the same offset. Applying them reverses their intended order. Reproduced saving `s/gpt-6.1-sol@high,s/other`: `high` lands on `s-other`, and **validation passes**. Fix: coalesce same-offset insertions in explicit structural order, with existing-entry fields before new sibling entries.

- **P1 — Separate saves silently overwrite colliding models.** [command.ts:144](/home/hatch/workspace/witan/src/models/command.ts:144): after saving `s/a/b` as `s-a-b`, saving `s/a-b` passes `sameConnection` and replaces its model, potentially changing an active participant without activation. Fix: reject occupied derived IDs whose model differs, or generate collision-free IDs.

- **P2 — Block-scalar replacement consumes the required newline.** [edit.ts:175](/home/hatch/workspace/witan/src/config/edit.ts:175): replacing `model: |-\n      old\n` produces `model: new    system_prompt: keep`. Saving fails validation. Fix: preserve the block scalar’s terminating line break when replacing it with an inline scalar.

- **P2 — Flow-map punctuation handling rejects valid inputs.** [edit.ts:157](/home/hatch/workspace/witan/src/config/edit.ts:157), [edit.ts:178](/home/hatch/workspace/witan/src/config/edit.ts:178), [edit.ts:195](/home/hatch/workspace/witan/src/config/edit.ts:195): removing `reasoning_effort: high , transport: mock` leaves a leading comma; insertion into maps with trailing commas produces `,,`. Fix: locate separator tokens through whitespace/comments and account for existing trailing commas.

- **P2 — Adding an absent roles section emits unindented children.** [edit.ts:229](/home/hatch/workspace/witan/src/config/edit.ts:229): output parses as `roles: null` with role fields at the document root; activation fails validation. Fix: indent the serialized role body, or serialize `{ roles: edits.roles }`.

- **P2 — Gemini pagination reports incomplete results as successful.** [discovery.ts:111](/home/hatch/workspace/witan/src/models/discovery.ts:111): a fifth response containing `nextPageToken` still returns `ok`, omitting subsequent models. Fix: exhaust pagination with repeated-token protection, or explicitly report truncation when a safety bound is reached.

Confirmed splice and collision failures with in-memory reproductions. No files modified.
