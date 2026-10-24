// ------------------------------------------------------- frozen projection
const USERINFO_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/]*@/;
/**
 * Strip credentials embedded in a base URL; undefined when none are
 * present. WHATWG URL parsing comes first: it accepts lenient spellings
 * (a single slash, tabs, backslashes for special schemes) that a
 * literal `scheme://` regex misses — e.g. `https:/user:pass@host/v1`
 * still parses with a username. Unparseable inputs (e.g. bare
 * host:port) fall back to the regex.
 */
function stripEmbeddedCredentials(raw) {
    try {
        const url = new URL(raw);
        if (url.username !== '' || url.password !== '') {
            url.username = '';
            url.password = '';
            return url.href;
        }
        return undefined;
    }
    catch {
        return USERINFO_RE.test(raw) ? raw.replace(USERINFO_RE, '$1') : undefined;
    }
}
/** Project a loader-resolved participant config to its freezable subset. Never copies api_key. */
export function projectFrozenParticipant(id, cfg) {
    if (typeof cfg.transport !== 'string' || !cfg.transport) {
        throw new Error(`checkpoint: participant "${id}" has no transport; cannot freeze roster`);
    }
    const out = { id, transport: cfg.transport };
    if (cfg.model !== undefined)
        out.model = cfg.model;
    if (cfg.base_url !== undefined) {
        // Trim first: leading whitespace defeats a start-anchored userinfo
        // check and would freeze embedded auth verbatim.
        const baseUrl = cfg.base_url.trim();
        const stripped = stripEmbeddedCredentials(baseUrl);
        if (stripped !== undefined) {
            out.base_url = stripped;
            out.base_url_auth_stripped = true;
        }
        else {
            out.base_url = baseUrl;
        }
    }
    if (cfg.reasoning_effort !== undefined)
        out.reasoning_effort = cfg.reasoning_effort;
    if (cfg.system_prompt !== undefined)
        out.system_prompt = cfg.system_prompt;
    // Field-by-field: a spread would copy any extra key a caller smuggled
    // into quota (e.g. a nested credential) straight into the checkpoint.
    if (cfg.quota !== undefined) {
        const quota = {};
        if (cfg.quota.rpm !== undefined)
            quota.rpm = cfg.quota.rpm;
        if (cfg.quota.rpd !== undefined)
            quota.rpd = cfg.quota.rpd;
        out.quota = quota;
    }
    if (cfg.quota_group !== undefined)
        out.quota_group = cfg.quota_group;
    if (cfg.free_tier !== undefined)
        out.free_tier = cfg.free_tier;
    out.had_credential = cfg.api_key !== undefined && cfg.api_key !== '';
    return out;
}
// ------------------------------------------------------------- validation
function isObj(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function fail(msg) {
    throw new Error(`checkpoint: ${msg}`);
}
function reqString(v, field) {
    if (typeof v !== 'string' || !v)
        fail(`${field} must be a non-empty string`);
    return v;
}
/** Required string that may legitimately be empty (a settled call can return ''). */
function reqStringAllowEmpty(v, field) {
    if (typeof v !== 'string')
        fail(`${field} must be a string`);
    return v;
}
function optString(v, field) {
    if (v === undefined)
        return undefined;
    if (typeof v !== 'string')
        fail(`${field} must be a string`);
    return v;
}
function reqInt(v, field, min) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min)
        fail(`${field} must be an integer >= ${min}`);
    return v;
}
function validatePending(v) {
    if (!isObj(v))
        fail('pending must be an object');
    const phase = reqString(v.phase, 'pending.phase');
    const pending = { phase };
    if (v.responses !== undefined) {
        if (!isObj(v.responses))
            fail('pending.responses must be an object');
        const responses = {};
        for (const [k, r] of Object.entries(v.responses)) {
            if (!isObj(r) || typeof r.ok !== 'boolean')
                fail(`pending.responses[${k}].ok must be a boolean`);
            responses[k] = { ok: r.ok, text: optString(r.text, `pending.responses[${k}].text`), error: optString(r.error, `pending.responses[${k}].error`) };
        }
        pending.responses = responses;
    }
    if (v.views !== undefined) {
        if (!isObj(v.views))
            fail('pending.views must be an object');
        const views = {};
        for (const [k, view] of Object.entries(v.views)) {
            if (!Array.isArray(view) || view.some((e) => !isObj(e) || typeof e.name !== 'string' || typeof e.text !== 'string')) {
                fail(`pending.views[${k}] must be an array of { name, text }`);
            }
            views[k] = view;
        }
        pending.views = views;
    }
    if (v.result !== undefined) {
        if (!isObj(v.result) || typeof v.result.ok !== 'boolean')
            fail('pending.result.ok must be a boolean');
        // A settled call can legitimately return '' (or fail with an empty
        // message): rejecting it here would make a valid pause checkpoint
        // unresumable. Empty outputs flow into the existing parse-degrade
        // path on resume instead of failing validation.
        pending.result = v.result.ok
            ? { ok: true, output: reqStringAllowEmpty(v.result.output, 'pending.result.output') }
            : { ok: false, error: reqStringAllowEmpty(v.result.error, 'pending.result.error') };
    }
    return pending;
}
function validateFrozenRoster(v) {
    if (!isObj(v))
        fail('frozen_roster must be an object');
    if (!Array.isArray(v.deliberators) || v.deliberators.some((d) => typeof d !== 'string'))
        fail('frozen_roster.deliberators must be string[]');
    reqString(v.decider, 'frozen_roster.decider');
    reqString(v.summarizer, 'frozen_roster.summarizer');
    if (typeof v.summarizerFallback !== 'boolean')
        fail('frozen_roster.summarizerFallback must be a boolean');
    if (v.verifier !== null && typeof v.verifier !== 'string')
        fail('frozen_roster.verifier must be a string or null');
    if (!Array.isArray(v.degraded) || v.degraded.some((d) => !isObj(d) || typeof d.id !== 'string'))
        fail('frozen_roster.degraded must be { id }[]');
    if (!Array.isArray(v.participants) || v.participants.some((p) => !isObj(p) || typeof p.id !== 'string' || typeof p.transport !== 'string')) {
        fail('frozen_roster.participants must be { id, transport }[]');
    }
    if (v.participants.some((p) => isObj(p) && 'api_key' in p))
        fail('frozen_roster.participants must never carry api_key');
    // Belt and braces for the projection above: a frozen base_url must
    // never carry embedded credentials, whatever spelling they used —
    // projection strips them, so any that survive are a bypass.
    for (const p of v.participants) {
        if (isObj(p) && typeof p.base_url === 'string' && stripEmbeddedCredentials(p.base_url.trim()) !== undefined) {
            fail('frozen_roster.participants[].base_url must never carry embedded credentials');
        }
    }
    if (v.participants.some((p) => isObj(p) && 'had_credential' in p && typeof p.had_credential !== 'boolean')) {
        fail('frozen_roster.participants[].had_credential must be a boolean');
    }
    for (const p of v.participants) {
        if (!isObj(p) || p.quota === undefined)
            continue;
        if (!isObj(p.quota) || Object.keys(p.quota).some((k) => k !== 'rpm' && k !== 'rpd') ||
            (p.quota.rpm !== undefined && typeof p.quota.rpm !== 'number') ||
            (p.quota.rpd !== undefined && typeof p.quota.rpd !== 'number')) {
            fail('frozen_roster.participants[].quota must contain only numeric rpm/rpd');
        }
    }
    return v;
}
/** Validate the v1 engine state inside a checkpoint (shape + phase consistency). */
export function validateV1CheckpointState(v, phase, maxRounds) {
    if (!isObj(v))
        fail('v1 state must be an object');
    if (!Array.isArray(v.rounds))
        fail('v1 state.rounds must be an array');
    if (typeof v.summaryMarkdown !== 'string')
        fail('v1 state.summaryMarkdown must be a string');
    if (typeof v.summaryStatus !== 'string')
        fail('v1 state.summaryStatus must be a string');
    if (v.verification !== null && !isObj(v.verification))
        fail('v1 state.verification must be an object or null');
    if (!Array.isArray(v.stages))
        fail('v1 state.stages must be an array');
    if (!Array.isArray(v.parseErrors))
        fail('v1 state.parseErrors must be an array');
    if (!Array.isArray(v.degraded))
        fail('v1 state.degraded must be an array');
    if (typeof v.startedAt !== 'string' || !v.startedAt)
        fail('v1 state.startedAt must be a non-empty string');
    // Deep structure: an array-shaped shell is not enough — resume
    // dereferences these fields, so a null round entry (or a malformed
    // response/stage/verification) must fail here, at startup, instead of
    // crashing resume with a TypeError. Empty strings are allowed where
    // the engine can legitimately record them (texts, errors, details).
    const STAGE_NAMES = ['rounds', 'summarize', 'verify', 'decide'];
    const STAGE_STATES = ['ok', 'partial', 'skipped', 'failed', 'unknown'];
    for (let i = 0; i < v.rounds.length; i++) {
        const r = v.rounds[i];
        if (!isObj(r) || typeof r.round !== 'number' || !Number.isInteger(r.round) || typeof r.blind !== 'boolean' || !Array.isArray(r.responses)) {
            fail(`v1 state.rounds[${i}] must be { round: int, blind: boolean, responses: [] }`);
        }
        for (let j = 0; j < r.responses.length; j++) {
            const x = r.responses[j];
            if (!isObj(x) || typeof x.participant !== 'string' || !x.participant || typeof x.ok !== 'boolean' ||
                (x.text !== undefined && typeof x.text !== 'string') || (x.error !== undefined && typeof x.error !== 'string')) {
                fail(`v1 state.rounds[${i}].responses[${j}] must be { participant: string, ok: boolean, text?: string, error?: string }`);
            }
        }
    }
    for (let i = 0; i < v.stages.length; i++) {
        const s = v.stages[i];
        if (!isObj(s) || typeof s.stage !== 'string' || !STAGE_NAMES.includes(s.stage) ||
            typeof s.status !== 'string' || !STAGE_STATES.includes(s.status) ||
            (s.detail !== undefined && typeof s.detail !== 'string')) {
            fail(`v1 state.stages[${i}] must be { stage: rounds|summarize|verify|decide, status: ok|partial|skipped|failed|unknown, detail?: string }`);
        }
    }
    for (const e of v.parseErrors) {
        if (typeof e !== 'string')
            fail('v1 state.parseErrors must be string[]');
    }
    for (let i = 0; i < v.degraded.length; i++) {
        const d = v.degraded[i];
        if (!isObj(d) || typeof d.id !== 'string' || !d.id ||
            (d.reason !== undefined && typeof d.reason !== 'string') || (d.detail !== undefined && typeof d.detail !== 'string')) {
            fail(`v1 state.degraded[${i}] must be { id: string, reason?: string, detail?: string }`);
        }
    }
    if (typeof v.summaryStatus !== 'string' || !STAGE_STATES.includes(v.summaryStatus)) {
        fail('v1 state.summaryStatus must be ok|partial|skipped|failed|unknown');
    }
    if (v.verification !== null) {
        const ver = v.verification;
        if (typeof ver.status !== 'string' || !['passed', 'failed', 'skipped', 'unknown'].includes(ver.status) ||
            typeof ver.verifier !== 'string' || !Array.isArray(ver.issues) ||
            ver.issues.some((x) => typeof x !== 'string') ||
            typeof ver.verifiedConclusion !== 'string' || typeof ver.rawText !== 'string' ||
            (ver.correctedSummary !== undefined && typeof ver.correctedSummary !== 'string')) {
            fail('v1 state.verification must be { status: passed|failed|skipped|unknown, verifier: string, issues: string[], verifiedConclusion: string, rawText: string, correctedSummary?: string }');
        }
    }
    if (phase !== 'preflight' && !phase.startsWith('round:') && phase !== 'summarize' && phase !== 'verify') {
        fail(`v1 checkpoint phase "${phase}" is not a valid boundary`);
    }
    const expectedRounds = phase === 'preflight' ? 0 : phase.startsWith('round:') ? Number(phase.slice('round:'.length)) : maxRounds;
    if (!Number.isInteger(expectedRounds) || expectedRounds > maxRounds)
        fail(`v1 checkpoint phase "${phase}" is not a valid boundary`);
    if (phase.startsWith('round:') && expectedRounds < 1)
        fail(`v1 checkpoint phase "${phase}" is not a valid boundary`);
    if (v.rounds.length !== expectedRounds)
        fail(`v1 state.rounds length must be ${expectedRounds} for phase "${phase}"`);
    if (phase === 'verify' && v.verification === null)
        fail('v1 state.verification must be set for phase "verify"');
    if (phase !== 'verify' && v.verification !== null)
        fail(`v1 state.verification must be null before phase "verify" (phase "${phase}")`);
    if ((phase === 'summarize' || phase === 'verify') && !['ok', 'partial', 'failed'].includes(v.summaryStatus)) {
        fail(`v1 state.summaryStatus must be ok|partial|failed for phase "${phase}"`);
    }
    return v;
}
/** Validate an unknown value as a Checkpoint; throws with a precise reason. Never accepts secrets. */
export function validateCheckpoint(v) {
    if (!isObj(v))
        fail('top level must be an object');
    if (v.schema_version !== 1)
        fail(`unsupported schema_version ${JSON.stringify(v.schema_version)} (this build supports 1)`);
    const cp = {
        schema_version: 1,
        job_id: reqString(v.job_id, 'job_id'),
        protocol: v.protocol === 'v1' || v.protocol === 'v2' ? v.protocol : fail('protocol must be "v1" or "v2"'),
        phase: reqString(v.phase, 'phase'),
        state: v.state,
        calls_made: reqInt(v.calls_made, 'calls_made', 0),
        topic: reqString(v.topic, 'topic'),
        max_rounds: reqInt(v.max_rounds, 'max_rounds', 1),
        roles: (() => {
            if (!isObj(v.roles))
                fail('roles must be an object');
            if (!Array.isArray(v.roles.deliberators) || v.roles.deliberators.some((d) => typeof d !== 'string'))
                fail('roles.deliberators must be string[]');
            return {
                deliberators: v.roles.deliberators,
                decider: reqString(v.roles.decider, 'roles.decider'),
                summarizer: reqString(v.roles.summarizer, 'roles.summarizer'),
                verifier: reqString(v.roles.verifier, 'roles.verifier'),
            };
        })(),
        frozen_roster: validateFrozenRoster(v.frozen_roster),
        updated_at: reqString(v.updated_at, 'updated_at'),
    };
    // P2-1: a v1 checkpoint's state is validated here, not only at
    // resume time — otherwise a corrupt checkpoints.json passes the
    // startup gate and only fails when someone tries to resume it,
    // contradicting the "corrupt checkpoint fails startup" promise.
    // (v2 state shapes are slice 2's job; the envelope above still
    // applies to them.)
    if (cp.protocol === 'v1')
        validateV1CheckpointState(cp.state, cp.phase, cp.max_rounds);
    if (v.pending !== undefined)
        cp.pending = validatePending(v.pending);
    if (v.audit_digest !== undefined) {
        if (!isObj(v.audit_digest) || typeof v.audit_digest.count !== 'number' || typeof v.audit_digest.tail !== 'string') {
            fail('audit_digest must be { count: number, tail: string }');
        }
        cp.audit_digest = v.audit_digest;
    }
    if (v.runtime_metadata !== undefined) {
        if (!Array.isArray(v.runtime_metadata))
            fail('runtime_metadata must be an array');
        cp.runtime_metadata = v.runtime_metadata;
    }
    return cp;
}
