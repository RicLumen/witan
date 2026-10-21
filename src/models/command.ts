/**
 * `witan models` command: discovery listing, candidate saving, activation.
 *
 * Modes:
 * - default: read-only listing (table, or --json for machines)
 * - --models a/b,c/d[@effort]: save selected candidates as participants
 * - --activate: additionally assign the saved set to roles
 * - interactive (TTY, no --models): numbered multi-select prompts
 *
 * Saving edits the raw YAML source (env references stay unexpanded);
 * activation is refused for transports that fail zero-tool admission.
 */
import { createInterface } from 'node:readline/promises';
import type { WitanConfig, ParticipantConfig, RolesConfig } from '../config/types.js';
import { loadConfig } from '../config/loader.js';
import { readRawConfig, rawParticipant, inheritConnection, editConfigText, writeConfigAtomic, type RawConfigFile } from '../config/edit.js';
import { discoverAll, type SourceDiscovery, type DiscoveredModel } from './discovery.js';
import { resolveReasoningEffort } from './catalog.js';

export interface ModelsCommandOptions {
  config?: string;
  json?: boolean;
  models?: string;
  activate?: boolean;
}

interface Selection {
  source: string;
  model: string;
  effort?: string;
}

const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_-]+/g, '-');

/** Participant id for a selection: reuse the source id for its own model. */
export function participantIdFor(raw: Record<string, unknown>, sel: Selection): string {
  const sourceEntry = rawParticipant(raw, sel.source);
  if (sourceEntry && (sourceEntry.model === sel.model || sourceEntry.model === undefined)) {
    return sel.source;
  }
  return `${sel.source}-${sanitize(sel.model)}`;
}

export function parseSelections(spec: string): Selection[] {
  return spec.split(',').map((part) => {
    const trimmed = part.trim();
    const [head, effort] = trimmed.split('@');
    const slash = head.indexOf('/');
    if (slash <= 0 || slash === head.length - 1) {
      throw new Error(`Invalid selection "${trimmed}": expected <source>/<model>[@<effort>]`);
    }
    return { source: head.slice(0, slash), model: head.slice(slash + 1), effort: effort || undefined };
  }).filter((s) => s.model.length > 0);
}

export async function runModelsCommand(opts: ModelsCommandOptions): Promise<void> {
  const config: WitanConfig = loadConfig(opts.config);
  let rawFile: RawConfigFile | null = null;
  try {
    rawFile = readRawConfig(opts.config);
  } catch {
    rawFile = null; // listing still works from defaults; saving will refuse
  }
  const discoveries = await discoverAll(config);

  let selections: Selection[] = [];
  if (opts.models) {
    selections = parseSelections(opts.models);
  }

  let interactive = false;
  let activate = opts.activate === true;
  if (!opts.models && !opts.json && process.stdin.isTTY) {
    interactive = true;
    const picked = await interactiveSelect(discoveries);
    selections = picked.selections;
    activate = picked.activate;
  }

  let saved: Record<string, ParticipantConfig> | undefined;
  let roles: RolesConfig | undefined;
  const warnings: string[] = [];

  if (selections.length > 0) {
    if (!rawFile) {
      throw new Error('No config file to write to. Run `witan init` first, then configure your providers.');
    }
    const result = buildSave(rawFile, discoveries, selections, activate, config);
    saved = result.saved;
    roles = result.roles;
    warnings.push(...result.warnings);
    const newText = editConfigText(rawFile.text, { upsertParticipants: saved, roles });
    writeConfigAtomic(rawFile.path, newText);
  }

  if (opts.json) {
    console.log(JSON.stringify({
      sources: discoveries.map(toJsonSource),
      ...(saved ? { saved: Object.keys(saved) } : {}),
      ...(roles ? { roles } : {}),
      ...(warnings.length ? { warnings } : {}),
    }, null, 2));
  } else {
    if (!saved) printTable(discoveries);
    if (!opts.models && !interactive && !process.stdin.isTTY) {
      console.log('\n(non-interactive terminal: listing only. Use --models <source>/<model>,... to save, --activate to assign roles.)');
    }
    for (const w of warnings) console.log(`  ! ${w}`);
    if (saved) {
      console.log(`\nSaved participants: ${Object.keys(saved).join(', ')}`);
      if (roles) {
        console.log(`Roles: deliberators=[${roles.deliberators.join(', ')}], decider=${roles.decider}, summarizer=${roles.summarizer}, verifier=${roles.verifier}`);
      } else {
        console.log('(saved as candidates only — not activated into roles)');
      }
    }
    const freeSources = discoveries.filter((d) => d.freeTier === 'yes');
    if (freeSources.length > 0) {
      console.log('\nNote: free-tier sources are flagged in config. Free-tier inputs may be used by the provider to improve their products — do not deliberate unpublished material on them unknowingly.');
    }
  }

  // Exit code: non-zero only when discovery found nothing usable at all.
  const anyModels = discoveries.some((d) => d.models.length > 0);
  if (!anyModels) process.exitCode = 1;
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
          ? `effort: ${m.catalog.reasoningEffortOptions.join('/')}`
          : 'effort: unsupported')
        : 'effort: unknown';
      console.log(`      - ${d.source}/${m.model}${m.verified ? '' : ' (catalog, unverified)'}  [${effort}]${m.catalog?.note ? `  ${m.catalog.note}` : ''}`);
    }
    if (d.models.length === 0) console.log('      (no models)');
  }
}

function buildSave(
  rawFile: RawConfigFile,
  discoveries: SourceDiscovery[],
  selections: Selection[],
  activate: boolean,
  config: WitanConfig
): { saved: Record<string, ParticipantConfig>; roles?: RolesConfig; warnings: string[] } {
  const warnings: string[] = [];
  const saved: Record<string, ParticipantConfig> = {};
  const bySource = new Map(discoveries.map((d) => [d.source, d]));

  for (const sel of selections) {
    const disc = bySource.get(sel.source);
    if (!disc) throw new Error(`Unknown source "${sel.source}" (not a configured participant)`);
    if (!disc.models.some((m) => m.model === sel.model)) {
      throw new Error(`Model "${sel.model}" was not discovered for source "${sel.source}"`);
    }
    const sourceRaw = rawParticipant(rawFile.raw, sel.source);
    if (!sourceRaw) throw new Error(`Source "${sel.source}" missing from raw config`);
    const id = participantIdFor(rawFile.raw, sel);
    const existing = rawParticipant(rawFile.raw, id);
    if (existing && existing.transport === sourceRaw.transport && existing.model !== undefined && existing.model !== sel.model) {
      throw new Error(`Participant id "${id}" already exists with model "${existing.model}"; rename it manually before saving "${sel.model}" under the same id`);
    }
    const entry = inheritConnection(sourceRaw);
    entry.model = sel.model;
    if (sel.effort !== undefined) entry.reasoning_effort = sel.effort;
    const resolution = resolveReasoningEffort(entry.transport, entry.model, entry.reasoning_effort);
    if (resolution.state === 'invalid' || resolution.state === 'unverified') {
      warnings.push(`${id}: ${resolution.warning}`);
      if (resolution.state === 'invalid') delete entry.reasoning_effort;
    }
    saved[id] = entry;
  }

  let roles: RolesConfig | undefined;
  if (activate) {
    const ids = Object.keys(saved);
    const blocked = ids.filter((id) => {
      const sel = selections.find((s) => participantIdFor(rawFile.raw, s) === id);
      return sel ? bySource.get(sel.source)?.admitted !== true : true;
    });
    if (blocked.length > 0) {
      throw new Error(
        `Activation refused: ${blocked.join(', ')} — their transports do not meet zero-tool deliberation admission. ` +
        'They can be saved as candidates, but cannot hold deliberation roles.'
      );
    }
    const current = config.roles;
    const pick = (currentId: string, fallbackIdx: number) =>
      ids.includes(currentId) ? currentId : ids[Math.min(fallbackIdx, ids.length - 1)];
    roles = {
      deliberators: ids,
      decider: pick(current.decider, 0),
      summarizer: pick(current.summarizer, 0),
      verifier: pick(current.verifier, Math.min(1, ids.length - 1)),
    };
  }
  return { saved, roles, warnings };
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
