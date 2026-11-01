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
import { isDeepStrictEqual } from 'node:util';
import { readFileSync, writeFileSync, renameSync, existsSync, rmSync, statSync, chmodSync, openSync, closeSync } from 'node:fs';
import { parse, parseDocument, stringify, isMap } from 'yaml';
import { DEFAULT_CONFIG } from './types.js';
import { expandEnv, validateConfig, defaultConfigPath } from './loader.js';
export function readRawConfig(explicitPath) {
    const path = explicitPath ?? defaultConfigPath();
    if (!existsSync(path))
        throw new Error(`Config file not found: ${path}`);
    const text = readFileSync(path, 'utf-8');
    const raw = parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Config document must be a non-empty mapping');
    }
    return { path, text, raw: raw };
}
/** Raw (unexpanded) participant entry of a source, for connection inheritance. */
export function rawParticipant(raw, id) {
    const participants = raw.participants;
    const entry = participants?.[id];
    if (!entry || typeof entry !== 'object')
        return undefined;
    return entry;
}
/**
 * Connection fields a new participant inherits from its source.
 * Credentials are copied as the raw reference (e.g. "${GOOGLE_API_KEY}"),
 * never the expanded value. system_prompt is participant-specific and is
 * deliberately NOT inherited.
 */
export function inheritConnection(source) {
    const out = { transport: source.transport };
    if (source.base_url !== undefined)
        out.base_url = source.base_url;
    if (source.api_key !== undefined)
        out.api_key = source.api_key;
    if (source.connection !== undefined)
        out.connection = source.connection;
    if (source.quota !== undefined)
        out.quota = source.quota;
    if (source.quota_group !== undefined)
        out.quota_group = source.quota_group;
    if (source.free_tier !== undefined)
        out.free_tier = source.free_tier;
    return out;
}
const lineStart = (text, offset) => text.lastIndexOf('\n', offset - 1) + 1;
const indentAt = (text, offset) => offset - lineStart(text, offset);
const scalarText = (value, flow = false) => flow ? JSON.stringify(value) : stringify(value).replace(/\n$/, '');
function blockEntry(id, entry, indent) {
    const pad = ' '.repeat(indent);
    const body = stringify(entry).replace(/\n$/, '');
    const bodyIndented = body.split('\n').map((l) => ' '.repeat(indent + 2) + l).join('\n');
    return `${pad}${scalarText(id)}:\n${bodyIndented}`;
}
function findPair(map, key) {
    return map.items.find((item) => {
        const k = item.key;
        return k != null && typeof k === 'object' && 'value' in k && k.value === key;
    });
}
function rangeOf(node) {
    const r = node.range;
    if (!r)
        throw new Error('YAML node has no source range; cannot splice safely');
    return r;
}
/**
 * Splice that inserts whole lines at a node boundary. YAML range semantics
 * differ by node kind (a block map's valueEnd includes its last line's
 * newline; a scalar's does not), so normalize here: the inserted block
 * starts on its own line and is newline-terminated when more content
 * follows, without ever gluing onto a neighbour or adding a blank line.
 */
function insertLinesAt(text, pos, block) {
    const prevNl = pos === 0 || text[pos - 1] === '\n';
    const atNl = pos < text.length && text[pos] === '\n';
    const prefix = prevNl ? '' : '\n';
    const suffix = atNl || pos >= text.length ? '' : '\n';
    return { start: pos, end: pos, text: prefix + block + suffix };
}
/** End offset for replacing a node, keeping one trailing newline in place. */
function replaceEnd(text, vs, ve) {
    return ve > vs && text[ve - 1] === '\n' ? ve - 1 : ve;
}
/**
 * Where to insert into a flow map (just before its closing brace) and
 * whether a separating comma is needed — a trailing comma or an empty
 * map needs none.
 */
function flowInsert(text, mapValueEnd) {
    let pos = mapValueEnd - 1;
    while (pos > 0 && /\s/.test(text[pos]))
        pos--; // land on '}'
    let needsComma = true;
    for (let i = pos - 1; i >= 0; i--) {
        if (/\s/.test(text[i]))
            continue;
        if (text[i] === ',' || text[i] === '{')
            needsComma = false;
        break;
    }
    return { pos, needsComma };
}
/**
 * Insert new keys into a top-level mapping, or append the section.
 * Existing keys are refused: instantiation never overwrites.
 */
function queueMapInserts(text, doc, splices, appends, section, entries) {
    if (entries.length === 0)
        return;
    const node = doc.getIn([section], true);
    if (node !== undefined && !isMap(node)) {
        throw new Error(`${section} section is not a mapping; refusing to edit`);
    }
    if (node && isMap(node)) {
        for (const [id] of entries) {
            if (findPair(node, id))
                throw new Error(`${section} entry "${id}" already exists; refusing to overwrite`);
        }
        const firstKeyIndent = node.items.length > 0 ? indentAt(text, rangeOf(node.items[0].key)[0]) : 2;
        if (node.flow) {
            const [, ve] = rangeOf(node);
            const inner = entries
                .map(([id, e]) => `${scalarText(id, true)}: ${stringify(e, { collectionStyle: 'flow' }).replace(/\n$/, '')}`)
                .join(', ');
            const ins = flowInsert(text, ve);
            splices.push({ start: ins.pos, end: ins.pos, text: ins.needsComma && node.items.length > 0 ? `, ${inner}` : inner });
        }
        else if (node.items.length === 0) {
            const [vs, ve] = rangeOf(node);
            const body = entries.map(([id, e]) => blockEntry(id, e, firstKeyIndent)).join('\n');
            splices.push({ start: vs, end: replaceEnd(text, vs, ve), text: `\n${body}` });
        }
        else {
            const [, ve] = rangeOf(node);
            const body = entries.map(([id, e]) => blockEntry(id, e, firstKeyIndent)).join('\n');
            splices.push({ ...insertLinesAt(text, ve, body), ord: 1 });
        }
    }
    else {
        const body = entries.map(([id, e]) => blockEntry(id, e, 2)).join('\n');
        appends.push(`${section}:\n${body}`);
    }
}
/** Apply edits as source splices; untouched bytes are preserved exactly. */
export function editConfigText(text, edits) {
    const doc = parseDocument(text);
    if (doc.errors.length > 0)
        throw new Error(`Config YAML parse error: ${doc.errors[0].message}`);
    const splices = [];
    const appends = [];
    queueMapInserts(text, doc, splices, appends, 'connections', Object.entries(edits.newConnections ?? {}));
    queueMapInserts(text, doc, splices, appends, 'auth', Object.entries(edits.newAuth ?? {}));
    const participantsNode = doc.getIn(['participants'], true);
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
            if (!pair)
                throw new Error(`Cannot patch unknown participant "${id}"`);
            const entryNode = pair.value;
            if (!isMap(entryNode))
                throw new Error(`Participant "${id}" is not a mapping; refusing to edit`);
            const keyIndent = entryNode.items.length > 0 ? indentAt(text, rangeOf(entryNode.items[0].key)[0]) : firstKeyIndent + 2;
            const fields = [];
            if (patch.model !== undefined)
                fields.push(['model', patch.model]);
            if (patch.reasoning_effort !== undefined)
                fields.push(['reasoning_effort', patch.reasoning_effort]);
            const missing = [];
            for (const [field, value] of fields) {
                const fp = findPair(entryNode, field);
                if (value === null) {
                    if (!fp)
                        continue;
                    const [ks] = rangeOf(fp.key);
                    const [, ve] = rangeOf(fp.value);
                    if (entryNode.flow) {
                        // Remove "key: value" plus one separating comma, wherever it
                        // sits (whitespace may surround it on either side).
                        const mapStart = entryNode.range?.[0] ?? ks;
                        const mapEnd = entryNode.range?.[1] ?? ve;
                        let commaAfter = -1;
                        for (let i = ve; i < mapEnd; i++) {
                            if (text[i] === ',') {
                                commaAfter = i;
                                break;
                            }
                            if (!/\s/.test(text[i]))
                                break;
                        }
                        if (commaAfter >= 0) {
                            splices.push({ start: ks, end: commaAfter + 1, text: '' });
                        }
                        else {
                            let commaBefore = -1;
                            for (let i = ks - 1; i >= mapStart; i--) {
                                if (text[i] === ',') {
                                    commaBefore = i;
                                    break;
                                }
                                if (!/\s/.test(text[i]))
                                    break;
                            }
                            splices.push(commaBefore >= 0
                                ? { start: commaBefore, end: ve, text: '' }
                                : { start: ks, end: ve, text: '' });
                        }
                    }
                    else {
                        const from = lineStart(text, ks);
                        let to = ve;
                        if (text[to] === '\n')
                            to += 1; // newline outside the value range: consume it
                        splices.push({ start: from, end: to, text: '' });
                    }
                    continue;
                }
                if (fp) {
                    const [vs, ve] = rangeOf(fp.value);
                    // replaceEnd keeps a block scalar's terminating newline in place.
                    splices.push({ start: vs, end: replaceEnd(text, vs, ve), text: scalarText(value, !!entryNode.flow) });
                }
                else {
                    missing.push([field, value]);
                }
            }
            // All absent fields go in as ONE insertion: several same-offset
            // insertions cannot be joined safely after the fact (a flow map
            // needs ", " between fields, not a newline).
            if (missing.length > 0) {
                const [, ve] = rangeOf(entryNode);
                if (entryNode.flow) {
                    const ins = flowInsert(text, ve);
                    const body = missing.map(([f, v]) => `${f}: ${scalarText(v, true)}`).join(', ');
                    splices.push({ start: ins.pos, end: ins.pos, text: `${ins.needsComma ? ', ' : ''}${body}` });
                }
                else {
                    const body = missing.map(([f, v]) => `${' '.repeat(keyIndent)}${f}: ${scalarText(v)}`).join('\n');
                    splices.push({ ...insertLinesAt(text, ve, body), ord: 0 });
                }
            }
        }
        // --- new entries ---
        if (newEntries.length > 0) {
            if (pm.flow) {
                const [, ve] = rangeOf(pm);
                const inner = newEntries
                    .map(([id, e]) => `${scalarText(id, true)}: ${stringify(e, { collectionStyle: 'flow' }).replace(/\n$/, '')}`)
                    .join(', ');
                const ins = flowInsert(text, ve);
                splices.push({ start: ins.pos, end: ins.pos, text: ins.needsComma && pm.items.length > 0 ? `, ${inner}` : inner, ord: 1 });
            }
            else if (pm.items.length === 0) {
                const [vs, ve] = rangeOf(pm);
                const body = newEntries.map(([id, e]) => blockEntry(id, e, firstKeyIndent)).join('\n');
                splices.push({ start: vs, end: replaceEnd(text, vs, ve), text: `\n${body}` });
            }
            else {
                const [, ve] = rangeOf(pm);
                const body = newEntries.map(([id, e]) => blockEntry(id, e, firstKeyIndent)).join('\n');
                splices.push({ ...insertLinesAt(text, ve, body), ord: 1 });
            }
        }
    }
    else if (newEntries.length > 0 || patches.length > 0) {
        if (patches.length > 0)
            throw new Error('Cannot patch participants: no participants section');
        const body = newEntries.map(([id, e]) => blockEntry(id, e, 2)).join('\n');
        appends.push(`participants:\n${body}`);
    }
    // --- roles replacement ---
    if (edits.roles) {
        const rolesNode = doc.getIn(['roles'], true);
        if (rolesNode && isMap(rolesNode)) {
            const [vs, ve] = rangeOf(rolesNode);
            if (rolesNode.flow) {
                splices.push({ start: vs, end: ve, text: stringify(edits.roles, { collectionStyle: 'flow' }).replace(/\n$/, '') });
            }
            else {
                const keyIndent = rolesNode.items.length > 0 ? indentAt(text, rangeOf(rolesNode.items[0].key)[0]) : 2;
                const body = stringify(edits.roles).replace(/\n$/, '');
                const indented = body.split('\n').map((l, i) => (i === 0 ? l : ' '.repeat(keyIndent) + l)).join('\n');
                splices.push({ start: vs, end: replaceEnd(text, vs, ve), text: indented });
            }
        }
        else if (rolesNode !== undefined) {
            throw new Error('roles section is not a mapping; refusing to edit');
        }
        else {
            const body = stringify(edits.roles).replace(/\n$/, '');
            appends.push(`roles:\n${body.split('\n').map((l) => `  ${l}`).join('\n')}`);
        }
    }
    // Coalesce same-offset insertions in structural order (fields of an
    // existing entry land before new sibling entries), joining members with
    // a newline when neither side supplies one; then apply descending.
    const insertGroups = new Map();
    const rest = [];
    for (const s of splices) {
        if (s.start === s.end) {
            const g = insertGroups.get(s.start) ?? [];
            g.push(s);
            insertGroups.set(s.start, g);
        }
        else {
            rest.push(s);
        }
    }
    const all = [...rest];
    for (const [start, group] of insertGroups) {
        group.sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
        let text2 = '';
        for (const g of group) {
            if (text2 && !text2.endsWith('\n') && !g.text.startsWith('\n'))
                text2 += '\n';
            text2 += g.text;
        }
        all.push({ start, end: start, text: text2 });
    }
    all.sort((a, b) => b.start - a.start);
    let out = text;
    for (const s of all) {
        out = out.slice(0, s.start) + s.text + out.slice(s.end);
    }
    if (appends.length > 0) {
        if (!out.endsWith('\n'))
            out += '\n';
        out += appends.join('\n') + '\n';
    }
    // Schema validation alone cannot detect a valid YAML splice changing meaning.
    const expected = doc.toJS();
    for (const [id, patch] of patches) {
        for (const [field, value] of Object.entries(patch)) {
            if (value === undefined)
                continue;
            if (value === null)
                delete expected.participants[id][field];
            else
                expected.participants[id][field] = value;
        }
    }
    if (newEntries.length > 0) {
        expected.participants ??= {};
        for (const [id, entry] of newEntries)
            expected.participants[id] = entry;
    }
    if (edits.roles)
        expected.roles = edits.roles;
    if (edits.newConnections && Object.keys(edits.newConnections).length > 0) {
        expected.connections ??= {};
        Object.assign(expected.connections, edits.newConnections);
    }
    if (edits.newAuth && Object.keys(edits.newAuth).length > 0) {
        expected.auth ??= {};
        Object.assign(expected.auth, edits.newAuth);
    }
    if (!isDeepStrictEqual(parse(out), expected)) {
        throw new Error('Config edit changed YAML semantics; refusing to write');
    }
    return out;
}
/** Parse edited text the way loadConfig would and run full validation. */
export function validateEditedText(text) {
    const raw = parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Edited config is not a mapping');
    }
    const expanded = expandEnv(structuredClone(raw));
    // loadConfig merges DEFAULT_CONFIG for absent top-level sections; mirror
    // that here so validation judges the same effective config.
    const merged = { ...structuredClone(DEFAULT_CONFIG), ...expanded };
    validateConfig(merged);
}
/**
 * Validate and check the base text before atomic replacement.
 * baseText is null only when the file did not exist at the base read.
 * On any failure the destination is untouched.
 */
export function writeConfigAtomic(path, newText, baseText) {
    validateEditedText(newText);
    const tmp = `${path}.tmp-${process.pid}`;
    let created = false;
    try {
        const fd = openSync(tmp, 'wx', 0o600);
        created = true;
        try {
            writeFileSync(fd, newText, 'utf-8');
        }
        finally {
            closeSync(fd);
        }
        let currentText = null;
        let mode = 0o600;
        try {
            currentText = readFileSync(path, 'utf-8');
            mode = statSync(path).mode & 0o7777;
        }
        catch (err) {
            if (err.code !== 'ENOENT')
                throw err;
        }
        if (currentText !== baseText) {
            throw new Error(`Config conflict: ${path} changed since it was read. Reload the config and retry your changes.`);
        }
        chmodSync(tmp, mode);
        renameSync(tmp, path);
    }
    catch (err) {
        if (created) {
            try {
                rmSync(tmp, { force: true });
            }
            catch { /* best effort */ }
        }
        throw err;
    }
}
