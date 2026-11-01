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
import { parseAllDocuments } from 'yaml';
import { loadConfig, validateConfig } from '../config/loader.js';
import { readRawConfig, rawParticipant, inheritConnection, editConfigText, writeConfigAtomic, } from '../config/edit.js';
import { discoverAll, transportAdmitted } from './discovery.js';
import { resolveReasoningEffort } from './catalog.js';
import { planInstantiation } from './presets.js';
const sanitize = (s) => s.replace(/[^a-zA-Z0-9_.-]+/g, '-');
/**
 * Participant id for a selection. The source id is reused ONLY for the
 * source's own configured model; every other model gets a suffixed id, so
 * distinct selections can never silently collapse into one participant.
 */
export function participantIdFor(raw, sel) {
    const sourceEntry = rawParticipant(raw, sel.source);
    if (sourceEntry && sourceEntry.model !== undefined && sourceEntry.model === sel.model) {
        return sel.source;
    }
    return `${sel.source}-${sanitize(sel.model)}`;
}
export function parseSelections(spec) {
    const out = [];
    const seen = new Map();
    for (const part of spec.split(',')) {
        const trimmed = part.trim();
        if (!trimmed)
            continue;
        const segments = trimmed.split('@');
        if (segments.length > 2 || (segments.length === 2 && !segments[1].trim())) {
            throw new Error(`Invalid selection "${trimmed}": expected <source>/<model>[@<effort>]`);
        }
        const [head, effort] = segments;
        const slash = head.indexOf('/');
        if (slash <= 0 || slash === head.length - 1) {
            throw new Error(`Invalid selection "${trimmed}": expected <source>/<model>[@<effort>]`);
        }
        const sel = { source: head.slice(0, slash), model: head.slice(slash + 1), effort: effort || undefined };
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
function sameConnection(a, b) {
    return a.transport === b.transport
        && (a.base_url ?? '') === (b.base_url ?? '')
        && (a.api_key ?? '') === (b.api_key ?? '')
        && (a.connection ?? '') === (b.connection ?? '')
        && (a.quota_group ?? '') === (b.quota_group ?? '');
}
export function buildSave(rawFile, discoveries, selections, activate, config) {
    const warnings = [];
    const newParticipants = {};
    const patchParticipants = {};
    const bySource = new Map(discoveries.map((d) => [d.source, d]));
    const idOwners = new Map();
    const savedIds = [];
    /** Final effective entries (for admission checks), keyed by participant id. */
    const finalTransports = new Map();
    for (const sel of selections) {
        const disc = bySource.get(sel.source);
        if (!disc)
            throw new Error(`Unknown source "${sel.source}" (not a configured participant)`);
        if (!disc.models.some((m) => m.model === sel.model)) {
            throw new Error(`Model "${sel.model}" was not discovered for source "${sel.source}"`);
        }
        const sourceRaw = rawParticipant(rawFile.raw, sel.source);
        if (!sourceRaw)
            throw new Error(`Source "${sel.source}" missing from raw config`);
        const id = participantIdFor(rawFile.raw, sel);
        const owner = idOwners.get(id);
        if (owner && (owner.source !== sel.source || owner.model !== sel.model)) {
            throw new Error(`Participant id collision: "${owner.source}/${owner.model}" and "${sel.source}/${sel.model}" both map to "${id}". ` +
                'Rename one of the sources in your config first.');
        }
        idOwners.set(id, sel);
        savedIds.push(id);
        // Validate the requested effort against the catalog up front.
        let effortToStore;
        let effortInvalid = false;
        if (sel.effort !== undefined) {
            const resolution = resolveReasoningEffort(sourceRaw.transport, sel.model, sel.effort);
            if (resolution.state === 'invalid') {
                warnings.push(`${id}: ${resolution.warning} (not stored)`);
                effortInvalid = true;
            }
            else {
                if (resolution.state === 'unverified')
                    warnings.push(`${id}: ${resolution.warning}`);
                effortToStore = sel.effort;
            }
        }
        const existing = rawParticipant(rawFile.raw, id);
        if (existing) {
            // Patch path: the existing entry must be the same connection,
            // otherwise this id belongs to a different account — refuse.
            if (!sameConnection(existing, sourceRaw)) {
                throw new Error(`Participant "${id}" already exists with a different connection (transport/endpoint/credentials) ` +
                    `than source "${sel.source}". Rename it manually before saving.`);
            }
            const patch = {};
            if (existing.model !== undefined && existing.model !== sel.model) {
                // This id already belongs to a different selection (possibly from
                // an earlier save). Retargeting it would silently change what an
                // existing — possibly active — participant points at.
                throw new Error(`Participant "${id}" already exists with model "${existing.model}"; refusing to retarget it to "${sel.model}". ` +
                    'Rename or remove the existing entry manually first.');
            }
            if (existing.model === undefined)
                patch.model = sel.model;
            if (effortToStore !== undefined)
                patch.reasoning_effort = effortToStore;
            else if (effortInvalid && existing.reasoning_effort !== undefined)
                patch.reasoning_effort = null;
            if (Object.keys(patch).length > 0)
                patchParticipants[id] = patch;
            finalTransports.set(id, existing.transport);
        }
        else {
            const entry = inheritConnection(sourceRaw);
            entry.model = sel.model;
            if (effortToStore !== undefined)
                entry.reasoning_effort = effortToStore;
            newParticipants[id] = entry;
            finalTransports.set(id, entry.transport);
        }
    }
    let roles;
    if (activate) {
        const blocked = savedIds.filter((id) => {
            const transport = finalTransports.get(id);
            return !transport || !transportAdmitted({ id, transport, freeTier: 'unknown' });
        });
        if (blocked.length > 0) {
            throw new Error(`Activation refused: ${blocked.join(', ')} — their transports do not meet zero-tool deliberation admission. ` +
                'They can be saved as candidates, but cannot hold deliberation roles.');
        }
        const current = config.roles;
        const pick = (currentId, fallbackIdx) => savedIds.includes(currentId) ? currentId : savedIds[Math.min(fallbackIdx, savedIds.length - 1)];
        roles = {
            deliberators: savedIds,
            decider: pick(current.decider, 0),
            summarizer: pick(current.summarizer, 0),
            verifier: pick(current.verifier, Math.min(1, savedIds.length - 1)),
        };
    }
    return { newParticipants, patchParticipants, roles, savedIds, warnings };
}
export async function runModelsCommand(opts, deps = {}) {
    // --- preset instantiation is a separate mode, dispatched BEFORE any
    // discovery (zero lister/generation calls) ---
    if (opts.as !== undefined && opts.preset === undefined) {
        throw new Error('--as requires --preset');
    }
    if (opts.preset !== undefined) {
        if (opts.models !== undefined || opts.activate || opts.interactive) {
            throw new Error('--preset cannot be combined with --models, --activate, or --interactive');
        }
        let rawFile;
        try {
            rawFile = readRawConfig(opts.config);
        }
        catch (err) {
            // Only a missing file becomes init guidance; malformed YAML and
            // other read failures keep their own diagnostics.
            if (err instanceof Error && err.message.includes('Config file not found')) {
                throw new Error('No config file to write to. Run `witan init` first, then instantiate presets.');
            }
            throw err;
        }
        // The pre-existing config must be valid as it stands (note:
        // loadConfig deliberately does not validate — validate the raw
        // file object directly). Instantiation is a pure append: it must
        // never make an invalid config valid by filling a dangling role
        // reference — that would be implicit activation of a source the
        // user never selected. validateConfig does not check `version`,
        // so check the first document's version separately.
        const firstDocVersion = parseAllDocuments(rawFile.text)[0]?.toJSON()?.version;
        if (firstDocVersion !== undefined && firstDocVersion !== 1) {
            throw new Error(`Unsupported config version: ${String(firstDocVersion)} (this witan supports version 1)`);
        }
        validateConfig(rawFile.raw);
        const plan = planInstantiation(rawFile, opts.preset, opts.as);
        const newText = editConfigText(rawFile.text, {
            newParticipants: { [plan.id]: plan.entry },
            newConnections: plan.connections,
            newAuth: plan.auth,
        });
        writeConfigAtomic(rawFile.path, newText, rawFile.text);
        if (opts.json) {
            console.log(JSON.stringify({
                created: plan.id,
                preset: plan.preset.id,
                participant: plan.entry,
                ...(plan.connections ? { connections: plan.connections } : {}),
                ...(plan.auth ? { auth: plan.auth } : {}),
            }, null, 2));
        }
        else {
            console.log(`Created source "${plan.id}" from preset "${plan.preset.id}" (${plan.preset.name}).`);
            console.log('Next: run `witan models` to discover its models and select participants.');
        }
        return;
    }
    const config = loadConfig(opts.config);
    let rawFile = null;
    try {
        rawFile = readRawConfig(opts.config);
    }
    catch {
        rawFile = null; // listing still works from defaults; saving will refuse
    }
    const discoveries = await discoverAll(config, deps.listers);
    let selections = [];
    if (opts.models)
        selections = parseSelections(opts.models);
    let activate = opts.activate === true;
    let tablePrinted = false;
    if (opts.interactive && !opts.models && !opts.json) {
        if (!process.stdin.isTTY) {
            console.log('(interactive mode needs a TTY; listing only)');
        }
        else {
            printTable(discoveries);
            tablePrinted = true;
            const picked = await interactiveSelect(discoveries);
            selections = picked.selections;
            activate = picked.activate;
        }
    }
    let plan;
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
        writeConfigAtomic(rawFile.path, newText, rawFile.text);
    }
    if (opts.json) {
        console.log(JSON.stringify({
            sources: discoveries.map(toJsonSource),
            ...(plan ? { saved: plan.savedIds } : {}),
            ...(plan?.roles ? { roles: plan.roles } : {}),
            ...(plan?.warnings.length ? { warnings: plan.warnings } : {}),
        }, null, 2));
    }
    else {
        if (!plan) {
            if (!tablePrinted)
                printTable(discoveries);
            if (!opts.models && !opts.interactive) {
                console.log('\n(listing only. --interactive to pick, or --models <source>/<model>,... to save; add --activate to assign roles.)');
            }
        }
        else {
            // In save mode, still surface per-source failures compactly.
            for (const d of discoveries) {
                if (d.status !== 'ok')
                    console.log(`  ! source ${d.source}: ${d.status}${d.detail ? ` — ${d.detail}` : ''}`);
            }
        }
        for (const w of plan?.warnings ?? [])
            console.log(`  ! ${w}`);
        if (plan) {
            console.log(`\nSaved participants: ${plan.savedIds.join(', ')}`);
            if (plan.roles) {
                console.log(`Roles: deliberators=[${plan.roles.deliberators.join(', ')}], decider=${plan.roles.decider}, summarizer=${plan.roles.summarizer}, verifier=${plan.roles.verifier}`);
            }
            else {
                console.log('(saved as candidates only — not activated into roles)');
            }
            const storedEffort = Object.values(plan.newParticipants).some((e) => e.reasoning_effort !== undefined) ||
                Object.values(plan.patchParticipants).some((p) => typeof p.reasoning_effort === 'string');
            if (storedEffort) {
                console.log('Note: reasoning_effort 已保存为参与者预设；生成请求将按运行时解析结果编码。无效值省略；目录外值会告警，有编码通道时尝试发送、无编码通道时在生成前明确报错；运行报告显示请求值与有效配置。（与合议协议的 effort 轮数参数相互独立。）');
            }
        }
        if (discoveries.some((d) => d.freeTier === 'yes')) {
            console.log('\nNote: free-tier sources are flagged in config. Free-tier inputs may be used by the provider to improve their products — do not deliberate unpublished material on them unknowingly.');
        }
    }
    // Exit code: non-zero only when every source failed discovery.
    const allFailed = discoveries.length > 0 && discoveries.every((d) => d.status === 'error' || d.status === 'no_auth');
    if (allFailed)
        process.exitCode = 1;
}
function toJsonSource(d) {
    return {
        source: d.source,
        transport: d.transport,
        status: d.status,
        detail: d.detail,
        admitted_zero_tool: d.admitted,
        free_tier: d.freeTier,
        models: d.models.map((m) => ({
            model: m.model,
            verified: m.verified,
            reasoning_effort_options: m.catalog ? m.catalog.reasoningEffortOptions : null,
            note: m.catalog?.note,
        })),
    };
}
function printTable(discoveries) {
    console.log('Model discovery (no generation calls made). Enumeration success does not');
    console.log('guarantee generation availability.\n');
    for (const d of discoveries) {
        const status = d.status === 'ok' ? 'OK  ' : d.status.toUpperCase().slice(0, 4);
        console.log(`${status} ${d.source} (${d.transport})${d.admitted ? '' : '  [not admitted for deliberation: zero-tool policy]'}${d.freeTier === 'yes' ? '  [free tier]' : ''}`);
        if (d.detail)
            console.log(`      ${d.detail}`);
        for (const m of d.models) {
            const effort = m.catalog
                ? (m.catalog.reasoningEffortOptions.length > 0
                    ? `reasoning_effort: ${m.catalog.reasoningEffortOptions.join('/')}`
                    : 'reasoning_effort: unsupported')
                : 'reasoning_effort: unknown';
            console.log(`      - ${d.source}/${m.model}${m.verified ? '' : ' (catalog, unverified)'}  [${effort}]${m.catalog?.note ? `  ${m.catalog.note}` : ''}`);
        }
        if (d.models.length === 0)
            console.log('      (no models)');
    }
}
async function interactiveSelect(discoveries) {
    const flat = [];
    for (const d of discoveries)
        for (const m of d.models)
            flat.push({ disc: d, model: m });
    if (flat.length === 0)
        return { selections: [], activate: false };
    console.log('\nSelect participants to save (comma-separated numbers, empty to cancel):');
    flat.forEach((f, i) => {
        console.log(`  ${i + 1}. ${f.disc.source}/${f.model.model}${f.disc.admitted ? '' : ' (candidate only — cannot be activated)'}`);
    });
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = await rl.question('> ');
        const idxs = answer.split(',').map((s) => Number(s.trim()) - 1).filter((n) => Number.isInteger(n) && n >= 0 && n < flat.length);
        const selections = [];
        for (const i of idxs) {
            const f = flat[i];
            let effort;
            const options = f.model.catalog?.reasoningEffortOptions ?? [];
            if (options.length > 0) {
                const a = await rl.question(`reasoning_effort for ${f.disc.source}/${f.model.model} (${options.join('/')}, empty = unset): `);
                if (a.trim()) {
                    if (!options.includes(a.trim())) {
                        console.log(`  ! "${a.trim()}" is not a native option; leaving unset`);
                    }
                    else {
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
    }
    finally {
        rl.close();
    }
}
