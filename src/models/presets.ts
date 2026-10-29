/**
 * Provider presets: built-in connection templates.
 *
 * A preset is a one-time copy template — instantiating it writes a plain
 * participant entry (transport + endpoint + credential reference) into
 * the config. Nothing about the preset is persisted; the resulting
 * source is indistinguishable from a hand-written one in every later
 * flow (discovery, candidate save, activation, admission).
 *
 * Credentials are written ONLY as unexpanded ${ENV_VAR} references.
 * Local no-auth presets write a placeholder literal (not a secret);
 * subscription CLI presets write no api_key at all.
 */
import type { ParticipantConfig } from '../config/types.js';
import type { RawConfigFile } from '../config/edit.js';

export interface ProviderPreset {
  id: string;
  name: string;
  transport: string;
  base_url?: string;
  /** Environment variable name; written to config as an unexpanded ${NAME} reference. */
  api_key_env?: string;
  /** Local endpoint whose default server ignores credentials; a placeholder literal is written. */
  local?: boolean;
  note?: string;
}

/** Placeholder written for local presets: the current provider requires a non-empty key. Not a secret. */
export const LOCAL_PLACEHOLDER_KEY = 'local';

/** Participant-id grammar for preset ids and --as names (selection syntax reserves / , @). */
export const PARTICIPANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const PRESETS: ProviderPreset[] = [
  {
    id: 'codex',
    name: 'ChatGPT (Codex CLI subscription)',
    transport: 'codex-cli',
    note: 'Requires Codex CLI logged in on this machine. CLI transports are not zero-tool admitted: candidate source only.',
  },
  {
    id: 'claude-code',
    name: 'Claude (Claude Code CLI subscription)',
    transport: 'claude-code',
    note: 'Requires Claude Code logged in on this machine. CLI transports are not zero-tool admitted: candidate source only.',
  },
  {
    id: 'gemini-aistudio',
    name: 'Google AI Studio (Gemini API)',
    transport: 'gemini-api',
    api_key_env: 'GOOGLE_API_KEY',
    note: 'Free tier measured at ~5 RPM / 20 RPD for one AI Studio project (2026-10; varies by model/project — check your account limits). Free-tier users should add quota / quota_group / free_tier: true themselves.',
  },
  {
    id: 'openai',
    name: 'OpenAI API',
    transport: 'openai-compatible',
    base_url: 'https://api.openai.com/v1',
    api_key_env: 'OPENAI_API_KEY',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek API',
    transport: 'openai-compatible',
    base_url: 'https://api.deepseek.com/v1',
    api_key_env: 'DEEPSEEK_API_KEY',
    note: 'Reasoning-effort catalog does not cover DeepSeek models yet; discovery shows effort as unknown (not unsupported).',
  },
  {
    id: 'anthropic',
    name: 'Anthropic API (OpenAI-compatible endpoint)',
    transport: 'openai-compatible',
    base_url: 'https://api.anthropic.com/v1',
    api_key_env: 'ANTHROPIC_API_KEY',
    note: 'Witan has no native anthropic-api transport; this uses Anthropic\'s OpenAI-compatible endpoint.',
  },
  {
    id: 'ollama',
    name: 'Ollama (local)',
    transport: 'openai-compatible',
    base_url: 'http://localhost:11434/v1',
    local: true,
    note: 'Default local server ignores the API key; a placeholder literal is written because the provider requires a non-empty key.',
  },
  {
    id: 'lmstudio',
    name: 'LM Studio (local)',
    transport: 'openai-compatible',
    base_url: 'http://localhost:1234/v1',
    local: true,
    note: 'Default local server (auth disabled) ignores the API key; a placeholder literal is written. If you enabled token auth on the server, replace it with a ${LM_STUDIO_API_KEY} reference.',
  },
  {
    id: 'magpie',
    name: 'Magpie gateway (local subscriptions as APIs)',
    transport: 'openai-compatible',
    base_url: 'http://127.0.0.1:3425/v1',
    local: true,
    note: 'Requires the magpie gateway running on this machine (default 127.0.0.1:3425). Model names are gateway names (codex/<model>, claude/<model>); the gateway holds your logins — witan never sees them, and no upstream credential is ever imported. The placeholder key satisfies the SDK; loopback requests need no valid gateway credential. If you access the gateway remotely or via a shared path, replace it with a ${MAGPIE_GATEWAY_KEY} reference and use the corresponding address. This slice does not wire returned usage into any ledger (receipt/ledger semantics live in S1); the served subscription is unverified; a shared model prefix does NOT imply a shared account pool, so no quota_group is inferred — set one yourself only if you know the accounts share a pool. Ledger note: receipt source is not inferred from this preset (preset origin is deliberately not persisted); to record these receipts as gateway-routed, set receipt_source: \'gateway\' on the participant entry.',
  },
];

const SUPPORTED_TRANSPORTS = ['codex-cli', 'claude-code', 'gemini-api', 'openai-compatible', 'mock'];

/** Integrity rules for the built-in catalog (spec acceptance 5). Throws on the first violation. */
export function validatePresets(presets: ProviderPreset[] = PRESETS): void {
  const seen = new Set<string>();
  for (const p of presets) {
    if (!PARTICIPANT_ID_RE.test(p.id)) throw new Error(`Preset "${p.id}": id does not match the participant-id grammar`);
    if (seen.has(p.id)) throw new Error(`Duplicate preset id "${p.id}"`);
    seen.add(p.id);
    if (!SUPPORTED_TRANSPORTS.includes(p.transport)) {
      throw new Error(`Preset "${p.id}": unsupported transport "${p.transport}"`);
    }
    if (p.transport === 'gemini-api' && p.base_url !== undefined) {
      throw new Error(`Preset "${p.id}": gemini-api does not accept base_url`);
    }
    if (p.api_key_env !== undefined && !/^[A-Z][A-Z0-9_]*$/.test(p.api_key_env)) {
      throw new Error(`Preset "${p.id}": api_key_env "${p.api_key_env}" is not a valid environment variable name`);
    }
    if (p.local && p.api_key_env !== undefined) {
      throw new Error(`Preset "${p.id}": local presets must not declare api_key_env`);
    }
    if (p.base_url !== undefined) {
      const url = new URL(p.base_url);
      const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
      if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) {
        throw new Error(`Preset "${p.id}": base_url must be https (http only for localhost)`);
      }
    }
  }
}

export function findPreset(id: string): ProviderPreset | undefined {
  return PRESETS.find((p) => p.id === id);
}

/** The participant entry a preset instantiates to. Connection fields only. */
export function presetEntry(preset: ProviderPreset): ParticipantConfig {
  const entry: ParticipantConfig = { transport: preset.transport };
  if (preset.base_url !== undefined) entry.base_url = preset.base_url;
  if (preset.api_key_env !== undefined) entry.api_key = '${' + preset.api_key_env + '}';
  else if (preset.local) entry.api_key = LOCAL_PLACEHOLDER_KEY;
  return entry;
}

export interface Instantiation {
  id: string;
  preset: ProviderPreset;
  entry: ParticipantConfig;
}

/**
 * Resolve an instantiation against the current raw config.
 * Intentionally stricter than the models save path: an occupied id is
 * always refused (instantiation only creates new sources).
 */
export function planInstantiation(rawFile: RawConfigFile, presetId: string, asName?: string): Instantiation {
  validatePresets();
  const preset = findPreset(presetId);
  if (!preset) {
    throw new Error(`Unknown preset "${presetId}". Available presets: ${PRESETS.map((p) => p.id).join(', ')}`);
  }
  const id = asName ?? preset.id;
  if (!PARTICIPANT_ID_RE.test(id)) {
    throw new Error(`Invalid participant id "${id}": must match ${PARTICIPANT_ID_RE.source}`);
  }
  // Own-key existence: a null or scalar entry still occupies the id
  // (rawParticipant would report it absent, and the write would then
  // fail later with a confusing duplicate-key error).
  const participants = (rawFile.raw.participants ?? {}) as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(participants, id)) {
    throw new Error(`Participant "${id}" already exists. Instantiation never overwrites; choose another name with --as.`);
  }
  return { id, preset, entry: presetEntry(preset) };
}

export function presetAuthLabel(preset: ProviderPreset): string {
  if (preset.api_key_env) return '${' + preset.api_key_env + '}';
  if (preset.local) return 'local (no auth)';
  return 'subscription login';
}

export async function runPresetsCommand(opts: { json?: boolean }): Promise<void> {
  validatePresets();
  if (opts.json) {
    // Serialize the preset data model itself: only fields that are set.
    console.log(JSON.stringify(PRESETS.map((p) => {
      const out: Record<string, unknown> = { id: p.id, name: p.name, transport: p.transport };
      if (p.base_url !== undefined) out.base_url = p.base_url;
      if (p.api_key_env !== undefined) out.api_key_env = p.api_key_env;
      if (p.local) out.local = true;
      if (p.note !== undefined) out.note = p.note;
      return out;
    }), null, 2));
    return;
  }
  console.log('Built-in provider presets. Instantiate one with:');
  console.log('  witan models --preset <id> [--as <name>]\n');
  for (const p of PRESETS) {
    console.log(`${p.id}  ${p.name}`);
    console.log(`      transport: ${p.transport}  endpoint: ${p.base_url ?? '(built-in)'}  auth: ${presetAuthLabel(p)}`);
    if (p.note) console.log(`      ${p.note}`);
  }
}
