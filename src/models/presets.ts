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
import type { AuthDeclaration, ConnectionConfig, ParticipantConfig } from '../config/types.js';
import type { RawConfigFile } from '../config/edit.js';
import { getProfile } from '../gateway/profiles.js';

/**
 * Gateway preset connection. The endpoint is an origin. Auth is one of
 * the four states: loopback writes explicit `none`; anything else writes
 * `unknown` until the user points it at a bearer credential from
 * `witan auth add-api-key`. No placeholder key is written.
 */
export interface PresetConnection {
  endpoint: string;
  wire_protocol: 'chat' | 'responses' | 'gemini';
  route_profile: string;
}

export interface ProviderPreset {
  id: string;
  name: string;
  transport: string;
  base_url?: string;
  /** Environment variable name; written to config as an unexpanded ${NAME} reference. */
  api_key_env?: string;
  /** Local endpoint whose default server ignores credentials; a placeholder literal is written. */
  local?: boolean;
  /** When set, instantiation writes connections + auth and a gateway participant. */
  connection?: PresetConnection;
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
    id: 'codex-responses',
    name: 'ChatGPT (official Responses, Sign in with ChatGPT or API key)',
    transport: 'openai-responses',
    connection: {
      endpoint: 'https://api.openai.com',
      wire_protocol: 'responses',
      route_profile: 'openai-responses-v1',
    },
    note: 'Official POST https://api.openai.com/v1/responses. Auth stays unknown until `witan auth login` (ChatGPT subscription) or `witan auth add-api-key`, then mode: credential, scheme: bearer. Does not read ~/.codex. No model, roles, or placeholder key.',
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
    id: 'gemini-generate',
    name: 'Gemini API (official streamGenerateContent)',
    transport: 'gemini-generate',
    connection: {
      endpoint: 'https://generativelanguage.googleapis.com',
      wire_protocol: 'gemini',
      route_profile: 'gemini-generate-content-v1',
    },
    note: 'Official POST https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent. Auth stays unknown until `witan auth add-api-key` or an imported gemini-oauth credential, then mode: credential, scheme: bearer. No Vertex, no Antigravity, no model, roles, or placeholder key.',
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
    transport: 'gateway',
    connection: {
      endpoint: 'http://127.0.0.1:3425',
      wire_protocol: 'chat',
      route_profile: 'openai-chat-v1',
    },
    note: 'Requires the magpie gateway (default 127.0.0.1:3425). Writes a chat connection and a gateway participant. Loopback auth is explicit none: witan sends no gateway key and does not read magpie config files. For any other address, the auth entry stays unknown until you add a bearer with `witan auth add-api-key` and point the connection at that credential. Model names are gateway names; none is special-cased. Quotas and X-Magpie-Provider / X-Magpie-Model are shown as magpie reported them. Pool attribution stays unknown, and a shared model prefix does not infer quota_group.',
  },
];

const SUPPORTED_TRANSPORTS = ['codex-cli', 'claude-code', 'gemini-api', 'openai-compatible', 'mock', 'gateway', 'openai-responses', 'gemini-generate'];

/** 127.0.0.0/8, localhost, and ::1. Magpie's default listener is 127.0.0.1. */
export function isLoopbackEndpoint(endpoint: string): boolean {
  const host = new URL(endpoint).hostname.toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  return nums[0] === 127 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
}

/**
 * Four-state auth for a gateway preset endpoint. Loopback is explicit
 * no-auth. Any other host is `unknown` (not admissible) until the user
 * replaces it with a bearer credential ref. Never a placeholder key.
 */
export function authDeclarationForEndpoint(endpoint: string): AuthDeclaration {
  return isLoopbackEndpoint(endpoint) ? { mode: 'none' } : { mode: 'unknown' };
}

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
    if (p.local && p.connection !== undefined) {
      throw new Error(`Preset "${p.id}": a connection preset is not a placeholder-key local preset`);
    }
    if (p.connection !== undefined) {
      if (p.transport !== 'gateway' && p.transport !== 'openai-responses' && p.transport !== 'gemini-generate') {
        throw new Error(`Preset "${p.id}": a connection preset must use transport gateway, openai-responses, or gemini-generate`);
      }
      if (p.base_url !== undefined || p.api_key_env !== undefined) {
        throw new Error(`Preset "${p.id}": a connection preset must not set base_url or api_key_env`);
      }
      let profile;
      try {
        profile = getProfile(p.connection.route_profile);
      } catch {
        throw new Error(`Preset "${p.id}": unknown route profile "${p.connection.route_profile}"`);
      }
      if (p.transport === 'gateway') {
        if (p.connection.wire_protocol !== 'chat' || profile.wireProtocol !== 'chat') {
          throw new Error(`Preset "${p.id}": a gateway preset is chat only`);
        }
      } else if (p.transport === 'openai-responses') {
        if (p.connection.wire_protocol !== 'responses' || p.connection.route_profile !== 'openai-responses-v1' || profile.wireProtocol !== 'responses') {
          throw new Error(`Preset "${p.id}": openai-responses requires profile openai-responses-v1`);
        }
      } else if (p.connection.wire_protocol !== 'gemini' || p.connection.route_profile !== 'gemini-generate-content-v1' || profile.wireProtocol !== 'gemini') {
        throw new Error(`Preset "${p.id}": gemini-generate requires profile gemini-generate-content-v1`);
      }
      let url: URL;
      try {
        url = new URL(p.connection.endpoint);
      } catch {
        throw new Error(`Preset "${p.id}": connection endpoint is not a URL`);
      }
      if (url.pathname !== '/' && url.pathname !== '') {
        throw new Error(`Preset "${p.id}": connection endpoint must be an origin`);
      }
      const isLocal = isLoopbackEndpoint(p.connection.endpoint);
      if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) {
        throw new Error(`Preset "${p.id}": connection endpoint must be https (http only for loopback)`);
      }
    } else if (p.transport === 'gateway' || p.transport === 'openai-responses' || p.transport === 'gemini-generate') {
      throw new Error(`Preset "${p.id}": transport ${p.transport} requires a connection`);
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

/** The participant entry a preset instantiates to. `id` is the written participant name. */
export function presetEntry(preset: ProviderPreset, id: string = preset.id): ParticipantConfig {
  if (preset.connection) return { transport: preset.transport, connection: id };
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
  /** Present when the preset writes a connection. Keyed by the participant id. */
  connections?: Record<string, ConnectionConfig>;
  /** Present with `connections`. Loopback is `none`; other hosts are `unknown`. */
  auth?: Record<string, AuthDeclaration>;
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
  const entry = presetEntry(preset, id);
  if (!preset.connection) return { id, preset, entry };
  const connections = rawFile.raw.connections;
  if (connections !== undefined && (typeof connections !== 'object' || connections === null || Array.isArray(connections))) {
    throw new Error('connections section is not a mapping; refusing to edit');
  }
  if (connections !== undefined && Object.prototype.hasOwnProperty.call(connections, id)) {
    throw new Error(`Connection "${id}" already exists. Instantiation never overwrites; choose another name with --as.`);
  }
  const authMap = rawFile.raw.auth;
  if (authMap !== undefined && (typeof authMap !== 'object' || authMap === null || Array.isArray(authMap))) {
    throw new Error('auth section is not a mapping; refusing to edit');
  }
  if (authMap !== undefined && Object.prototype.hasOwnProperty.call(authMap, id)) {
    throw new Error(`Auth "${id}" already exists. Instantiation never overwrites; choose another name with --as.`);
  }
  const officialResponses = preset.transport === 'openai-responses';
  const officialGemini = preset.transport === 'gemini-generate';
  const connection: ConnectionConfig = {
    endpoint: preset.connection.endpoint,
    wire_protocol: preset.connection.wire_protocol,
    route_profile: preset.connection.route_profile,
    auth_ref: id,
    // Magpie reports windows separately. This declaration is not a
    // verification of which account pays (UAA-L08, UAA-L11). The
    // official direct presets likewise do not claim a verified pool.
    quota_pool: { pool_state: 'unknown' },
    capability: officialResponses
      ? { generation: 'responses', tools: 'none' }
      : officialGemini
        ? { generation: 'gemini', tools: 'none' }
        : { generation: 'chat', tools: 'none' },
    visibility: officialResponses || officialGemini ? 'direct' : 'gateway',
  };
  return {
    id,
    preset,
    entry,
    connections: { [id]: connection },
    auth: { [id]: officialResponses || officialGemini ? { mode: 'unknown' } : authDeclarationForEndpoint(preset.connection.endpoint) },
  };
}

export function presetAuthLabel(preset: ProviderPreset): string {
  if (preset.connection) {
    return authDeclarationForEndpoint(preset.connection.endpoint).mode === 'none'
      ? 'loopback (no auth)'
      : 'unknown until a bearer credential is added';
  }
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
      if (p.connection) out.connection = p.connection;
      if (p.note !== undefined) out.note = p.note;
      return out;
    }), null, 2));
    return;
  }
  console.log('Built-in provider presets. Instantiate one with:');
  console.log('  witan models --preset <id> [--as <name>]\n');
  for (const p of PRESETS) {
    console.log(`${p.id}  ${p.name}`);
    const endpoint = p.connection?.endpoint ?? p.base_url ?? '(built-in)';
    console.log(`      transport: ${p.transport}  endpoint: ${endpoint}  auth: ${presetAuthLabel(p)}`);
    if (p.note) console.log(`      ${p.note}`);
  }
}
