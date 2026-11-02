#!/usr/bin/env node
/**
 * witan CLI — many models deliberate, one executes.
 */
import { Command } from 'commander';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { constants } from 'node:os';
import { join, dirname } from 'node:path';
import { loadConfig, validateConfig, defaultConfigPath } from './config/loader.js';
import { DEFAULT_CONFIG } from './config/types.js';
import { gatewayCreateProvider } from './gateway/create-provider.js';
import { deliberate } from './deliberation/protocol.js';
import { informationGapLines, openMajorRiskLines, renderV1Report, renderV2Report, confirmationTallyLine } from './cli-report.js';
import { formatLedgerReceipt, formatPoolObservation, formatReceipt } from './deliberation/output.js';
import { formatEffortDiagnostic } from './models/catalog.js';
import { killAllCliChildren } from './providers/cli/base.js';
import { throwIfAborted, withAbortSignal } from './utils/cancellation.js';
import { stringify } from 'yaml';
import { version } from './version.js';
const program = new Command();
program.name('witan').description('Many models deliberate, one executes.').version(version);
program
    .command('init')
    .description('Write a starter config to ~/.witan/config.yaml')
    .action(() => {
    const path = defaultConfigPath();
    if (existsSync(path)) {
        console.log(`Config already exists: ${path}`);
        return;
    }
    mkdirSync(dirname(path), { recursive: true });
    const doc = `# witan config — roles are assignments, not architecture.\n# Replace participants with your own subscriptions / API keys.\n# Secrets: use \${ENV_VAR} and keep values out of this file.\n` + stringify(DEFAULT_CONFIG);
    writeFileSync(path, doc);
    console.log(`Wrote ${path}`);
});
program
    .command('deliberate')
    .description('Run multi-model deliberation on a topic')
    .argument('<topic>', 'the question or task to deliberate')
    .option('-c, --config <path>', 'config file path')
    .option('-r, --rounds <n>', 'debate rounds (overrides config)')
    .option('--protocol <v>', 'deliberation protocol: v1|v2 (default v1)')
    .option('-o, --output <path>', 'write JSON result to path')
    .option('--report <path>', 'write markdown report to path')
    .action(async (topic, opts) => {
    const config = loadConfig(opts.config);
    // Only override when the user explicitly passed --rounds (R16).
    // commander leaves it undefined when absent now (no default).
    if (opts.rounds !== undefined) {
        if (!/^[0-9]+$/.test(opts.rounds))
            throw new Error(`--rounds must be an integer 1..10, got "${opts.rounds}"`);
        const n = Number(opts.rounds);
        if (!Number.isSafeInteger(n) || n < 1 || n > 10)
            throw new Error('--rounds must be an integer 1..10');
        config.deliberation = { ...config.deliberation, max_rounds: n };
    }
    const protocol = opts.protocol ?? 'v1';
    if (protocol !== 'v1' && protocol !== 'v2') {
        throw new Error(`--protocol must be v1|v2, got "${opts.protocol}"`);
    }
    validateConfig(config);
    // Persistence (spec: docs/architecture/persistence.md): a
    // quota-consuming CLI run holds the same state lock as the MCP
    // server and charges the same durable ledger — the two entry
    // points share account quota, so they must never keep separate
    // books. Volatile opt-in skips both.
    const { isVolatileOptIn, resolveStateDir, StateLock } = await import('./persistence/state-dir.js');
    const { ensureStateDir } = await import('./persistence/durable-fs.js');
    const { PersistenceHealth } = await import('./persistence/health.js');
    const { FileQuotaStore } = await import('./persistence/stores.js');
    const { QuotaLedger, QuotaScheduler } = await import('./deliberation/scheduler.js');
    let lock;
    let scheduler;
    let ledger;
    // Node's default SIGINT/SIGTERM exits immediately, so this async
    // finally never runs: the state lock stays behind and detached CLI
    // children keep running. A handler aborts the in-flight run (the
    // same signal the engines and CLI providers already observe) and
    // lets finally reap those children and release the lock.
    const controller = new AbortController();
    let interrupted;
    const onSignal = (sig) => {
        if (interrupted)
            return;
        interrupted = sig;
        // Fail closed before any later success path can clear it.
        process.exitCode = 128 + constants.signals[sig];
        controller.abort();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    // P2-3: lock acquisition and quota setup live INSIDE the
    // try/finally — a failure between acquire() and the old try block
    // (e.g. a corrupt quota.json) used to leak the lock.
    try {
        if (!isVolatileOptIn()) {
            const dir = resolveStateDir();
            ensureStateDir(dir);
            lock = StateLock.acquire(dir);
            const health = new PersistenceHealth('durable');
            ledger = new QuotaLedger({
                persistence: new FileQuotaStore(join(dir, 'quota.json'), health),
                health,
            });
            const quotaGroups = Object.fromEntries(Object.entries(config.participants)
                .filter(([, participant]) => participant.quota_group !== undefined)
                .map(([id, participant]) => [id, participant.quota_group]));
            scheduler = new QuotaScheduler(200, ledger, { quotaGroups });
        }
        if (protocol === 'v2') {
            await runDeliberateV2(topic, config, opts, scheduler, controller.signal, ledger);
            return;
        }
        console.log(`Deliberating: ${topic}`);
        // reasoning_effort summary (runtime spec §5): printed as the
        // snapshot freezes at run preparation, one line per participant;
        // the same records feed the report's configuration section.
        let effortDiags = [];
        const result = await withAbortSignal(controller.signal, () => deliberate(topic, config, {
            onEvent: (e) => console.log(`  [${e}]`),
            scheduler,
            createProvider: gatewayCreateProvider(config),
            onEffortDiagnostics: (diags) => {
                effortDiags = diags;
                for (const d of diags)
                    console.log(formatEffortDiagnostic(d));
            },
        }));
        // An abort that landed as the run returned must not be printed as success.
        throwIfAborted(controller.signal);
        console.log(`\nStatus: ${result.status}`);
        for (const s of result.stages) {
            console.log(`  ${s.stage}: ${s.status}${s.detail ? ` (${s.detail})` : ''}`);
        }
        if (result.degraded.length > 0) {
            console.log('Degraded participants (excluded):');
            for (const d of result.degraded)
                console.log(`  - ${d.id}: ${d.reason} ${d.detail ?? ''}`);
        }
        console.log(`\nDecision (decider: ${result.decision.decider}, confidence: ${result.decision.confidence}):`);
        console.log(result.decision.conclusion.slice(0, 800) || '(no conclusion produced)');
        if (result.decision.dissent.length > 0) {
            console.log('Unresolved dissent:');
            for (const d of result.decision.dissent)
                console.log(`  - ${d}`);
        }
        console.log(`\nVerification: ${result.verification.status}`);
        if (result.verification.issues.length > 0) {
            console.log('Verifier issues:');
            for (const issue of result.verification.issues)
                console.log(`  - ${issue}`);
        }
        else {
            console.log('Verifier issues: (none)');
        }
        console.log('Information gaps:');
        for (const line of informationGapLines(result.informationGaps, result.gapsBlockConclusion))
            console.log(`  ${line}`);
        console.log(`\nApproved action items (${result.actionItems.length}):`);
        for (const a of result.actionItems) {
            console.log(`  [${a.id}] ${a.title} (owner: ${a.owner})`);
        }
        if (result.parseErrors.length > 0) {
            console.log('\nParse problems (explicit, not silent):');
            for (const e of result.parseErrors)
                console.log(`  ! ${e}`);
        }
        console.log(`\nModel calls made: ${result.callsMade}`);
        const receiptLines = [];
        for (const round of result.rounds) {
            for (const r of round.responses) {
                const line = formatReceipt(`round ${round.round} ${r.participant}`, r.receipt);
                if (line)
                    receiptLines.push(line);
            }
        }
        for (const [label, receipt] of [
            ['summarize', result.summaryReceipt],
            ['verify', result.verification.receipt],
            ['decide', result.decision.receipt],
        ]) {
            const line = formatReceipt(label, receipt);
            if (line)
                receiptLines.push(line);
        }
        if (receiptLines.length > 0) {
            console.log('\nReceipts (requested / reported; mismatch flagged, unknown never zero):');
            for (const line of receiptLines)
                console.log(`  ${line}`);
        }
        printQuotaPools(config, ledger);
        await printMagpieQuotaStatus(config);
        if (opts.output) {
            writeFileSync(opts.output, JSON.stringify(result, null, 2));
            console.log(`\nJSON saved to ${opts.output}`);
        }
        if (opts.report) {
            writeFileSync(opts.report, renderV1Report(result, effortDiags));
            console.log(`Report saved to ${opts.report}`);
        }
    }
    catch (err) {
        if (!interrupted)
            throw err;
        console.error(`Interrupted by ${interrupted}; deliberation aborted`);
    }
    finally {
        // Keep the handler until the lock is gone so a second signal
        // cannot take the default exit and skip the release.
        try {
            await killAllCliChildren();
        }
        finally {
            lock?.release();
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
        }
    }
});
program
    .command('doctor')
    .description('Check provider availability (honest about what is checked)')
    .option('-c, --config <path>', 'config file path')
    .action(async (opts) => {
    const { resolveParticipants, withProviderScope } = await import('./providers/factory.js');
    const { probeEndpoint } = await import('./providers/reachability.js');
    const config = loadConfig(opts.config);
    const skipped = [];
    const ids = [];
    for (const id of Object.keys(config.participants)) {
        const participant = config.participants[id];
        // A gateway connection source has no model until `witan models`
        // saves one. Constructing it throws; it is not a runnable check.
        if ((participant?.transport === 'gateway' || participant?.transport === 'openai-responses' || participant?.transport === 'gemini-generate') && !participant.model)
            skipped.push(id);
        else
            ids.push(id);
    }
    await withProviderScope(async () => {
        const resolved = ids.length === 0 ? [] : await resolveParticipants(ids, config.participants, gatewayCreateProvider(config));
        console.log('Availability is preflight only — a passing check does not guarantee');
        console.log('login, subscription tier, or generation quota at call time.\n');
        for (const id of skipped) {
            const participant = config.participants[id];
            const name = participant?.connection;
            const endpoint = name ? config.connections?.[name]?.endpoint : undefined;
            if (participant?.transport === 'gateway' && endpoint && await probeEndpoint(endpoint) === 'local-unreachable') {
                console.log(`FAIL ${id} (gateway/no model)`);
                console.log('      local-unreachable: local service unreachable');
                continue;
            }
            console.log(`SKIP ${id} (${participant?.transport ?? 'gateway'} source, no model yet)`);
        }
        for (const r of resolved) {
            const mark = r.status.available ? 'OK  ' : 'FAIL';
            console.log(`${mark} ${r.id} (${r.provider.transport}/${r.provider.model || 'default'})`);
            console.log(`      ${r.status.detail ?? r.status.reason ?? ''}`);
        }
    });
    await printMagpieQuotaStatus(config);
});
program
    .command('presets')
    .description('List built-in provider presets (connection templates)')
    .option('--json', 'machine-readable output')
    .action(async (opts) => {
    const { runPresetsCommand } = await import('./models/presets.js');
    await runPresetsCommand(opts);
});
program
    .command('models')
    .description('Discover models per configured source, save participants, activate roles')
    .option('-c, --config <path>', 'config file path')
    .option('--json', 'machine-readable output')
    .option('--interactive', 'pick participants interactively (requires a TTY)')
    .option('--models <list>', 'save selections: <source>/<model>[@<effort>], comma-separated')
    .option('--preset <id>', 'instantiate a built-in provider preset as a new source (see: witan presets)')
    .option('--as <name>', 'participant name for --preset (default: the preset id)')
    .option('--activate', 'assign the saved set to deliberation roles')
    .action(async (opts) => {
    const { runModelsCommand } = await import('./models/command.js');
    await runModelsCommand(opts);
});
const stateCommand = program
    .command('state')
    .description('Work with persisted state (terminal jobs / handoffs / quota)');
stateCommand
    .command('export')
    .description('Export persisted jobs and handoffs as one versioned JSON snapshot (read-only, lock-free)')
    .option('--out <file>', 'write to file instead of stdout')
    .action(async (opts) => {
    const { buildStateExport } = await import('./persistence/export.js');
    const snapshot = buildStateExport();
    const text = JSON.stringify(snapshot, null, 2);
    if (opts.out) {
        writeFileSync(opts.out, text + '\n');
        console.log(`State exported to ${opts.out}`);
    }
    else {
        console.log(text);
    }
});
program
    .command('tune')
    .description('Run empirical tuning grid (ROADMAP item 8): v1 rounds x reasoning_effort')
    .option('--tasks <path>', 'task corpus JSON (default: bundled corpus)')
    .option('--grid <path>', 'grid JSON {maxRounds, efforts} (default: maxRounds [1,2,3], efforts [default])')
    .option('--out <dir>', 'output directory', './tuning-report')
    .option('-c, --config <path>', 'config file path')
    .option('--mock', 'use mock providers (no quota, smoke runs)')
    .option('--yes', 'skip cost confirmation')
    .action(async (opts) => {
    const { runTuneCommand } = await import('./tuning/cli.js');
    const config = loadConfig(opts.config);
    validateConfig(config);
    // Same interrupt contract as deliberate: Node's default handler
    // would exit before the async finally, leaving the state lock and
    // any detached CLI children behind. Abort the grid, reap children,
    // then release the lock.
    const controller = new AbortController();
    let interrupted;
    const onSignal = (sig) => {
        if (interrupted)
            return;
        interrupted = sig;
        process.exitCode = 128 + constants.signals[sig];
        controller.abort();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    let lock;
    try {
        const { reportPath, jsonPath } = await runTuneCommand({
            tasksPath: opts.tasks,
            gridPath: opts.grid,
            outDir: opts.out,
            baseConfig: config,
            mock: opts.mock,
            yes: opts.yes,
            signal: controller.signal,
            onLock: (held) => { lock = held; },
        });
        throwIfAborted(controller.signal);
        console.log(`Tuning report saved to ${reportPath}`);
        console.log(`Tuning JSON saved to ${jsonPath}`);
    }
    catch (err) {
        if (!interrupted)
            throw err;
        console.error(`Interrupted by ${interrupted}; tuning aborted`);
    }
    finally {
        try {
            await killAllCliChildren();
        }
        finally {
            lock?.release();
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
        }
    }
});
program
    .command('mcp')
    .description('Start the MCP server over stdio (deliberate / deliberation_status / resume_deliberation / handoff tools)')
    .option('-c, --config <path>', 'config file path')
    .action(async (opts) => {
    const { runMcpServer } = await import('./mcp/server.js');
    const { JobManager, DELIBERATE_TOOL, DELIBERATION_STATUS_TOOL, RESUME_DELIBERATION_TOOL, jobToResult } = await import('./mcp/jobs.js');
    const { HandoffStore } = await import('./handoff/store.js');
    const { buildHandoffTools } = await import('./handoff/tools.js');
    const { PersistenceHealth } = await import('./persistence/health.js');
    const { isVolatileOptIn } = await import('./persistence/state-dir.js');
    const { openDurableState } = await import('./persistence/bootstrap.js');
    const { QuotaLedger } = await import('./deliberation/scheduler.js');
    const configPath = opts.config;
    // Validate early so a broken config fails fast instead of per-job.
    validateConfig(loadConfig(configPath));
    // State startup (spec: docs/architecture/persistence.md): durable
    // by default; volatile only via explicit WITAN_STATE_VOLATILE=1.
    // Any state failure aborts startup — never serve from empty state.
    let manager;
    let handoffStore;
    let health;
    let lock;
    try {
        if (isVolatileOptIn()) {
            health = new PersistenceHealth('volatile');
            manager = new JobManager(() => loadConfig(configPath), { health });
            handoffStore = new HandoffStore({ health });
        }
        else {
            const state = openDurableState((msg) => process.stderr.write(`[witan-mcp] ${msg}\n`));
            health = state.health;
            lock = state.lock;
            const ledger = new QuotaLedger({ persistence: state.quotaStore, health });
            manager = new JobManager(() => loadConfig(configPath), { jobStore: state.jobStore, checkpointStore: state.checkpointStore, health, ledger });
            handoffStore = HandoffStore.fromEvents(state.handoffEvents, {
                health,
                appendEvent: (ev) => state.handoffLog.append(ev),
            });
        }
    }
    catch (err) {
        process.stderr.write(`[witan-mcp] state startup failed: ${err.message}\n`);
        process.exit(1);
    }
    await runMcpServer({
        name: 'witan',
        version,
        // P2-4: the unified response layer reads this for error
        // responses, so every tool error carries the persistence mode.
        persistenceAnnotation: () => health.annotation(),
        tools: [
            {
                definition: DELIBERATE_TOOL,
                handler: async (args) => {
                    const job = manager.start(args);
                    const ann = manager.persistenceAnnotation();
                    return {
                        job_id: job.id, status: job.status,
                        hint: 'poll deliberation_status with this job_id',
                        ...(ann ? { persistence: ann } : {}),
                    };
                },
            },
            {
                definition: DELIBERATION_STATUS_TOOL,
                handler: async (args) => {
                    const id = JobManager.validateStatusArgs(args);
                    const job = manager.get(id);
                    if (job)
                        return jobToResult(job, manager.persistenceAnnotation());
                    // Item 4 slice 3: no live job, but a valid checkpoint exists —
                    // the job is checkpointed, not unknown.
                    const view = manager.checkpointedView(id);
                    const ann = manager.persistenceAnnotation();
                    if (view)
                        return { ...view, ...(ann ? { persistence: ann } : {}) };
                    throw new Error(`Unknown job_id: ${args.job_id}`);
                },
            },
            {
                definition: RESUME_DELIBERATION_TOOL,
                handler: async (args) => {
                    const job = manager.resume(args);
                    const ann = manager.persistenceAnnotation();
                    return {
                        job_id: job.id, status: job.status,
                        hint: 'poll deliberation_status with this job_id',
                        ...(ann ? { persistence: ann } : {}),
                    };
                },
            },
            ...buildHandoffTools(handoffStore, (id) => manager.get(id), {
                persistenceAnnotation: () => health.annotation(),
            }),
        ],
        onLog: (msg) => process.stderr.write(`[witan-mcp] ${msg}\n`),
        onShutdown: async () => {
            try {
                await manager.shutdown();
            }
            finally {
                lock?.release();
            }
        },
    });
});
/** After the run. A magpie read failure is a status line, not a failed run. */
async function printMagpieQuotaStatus(config) {
    const { magpieQuotaStatusLines } = await import('./providers/api/magpie-quota.js');
    const lines = await magpieQuotaStatusLines(config);
    if (lines.length === 0)
        return;
    console.log('\nMagpie quotas (reported by magpie, pool unknown, does not gate calls):');
    for (const line of lines)
        console.log(`  ${line}`);
}
function printQuotaPools(config, ledger) {
    if (!ledger)
        return;
    const seen = new Set();
    const quotaLines = [];
    for (const [id, participant] of Object.entries(config.participants)) {
        const key = participant.quota_group !== undefined ? `group:${participant.quota_group}` : `participant:${id}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        const line = formatPoolObservation(key, ledger.poolObservation(key));
        if (line)
            quotaLines.push(line);
    }
    if (quotaLines.length > 0) {
        console.log('\nQuota pools (remaining unknown is never zero or unlimited; descriptions merge current declarations with retained last-known values):');
        for (const line of quotaLines)
            console.log(`  ${line}`);
    }
}
/** v2 协议的 CLI 输出（v1 的打印逻辑不动）。 */
async function runDeliberateV2(topic, config, opts, scheduler, signal, ledger) {
    const { deliberateV2 } = await import('./consensus/protocol.js');
    const { withProviderScope } = await import('./providers/factory.js');
    console.log(`Deliberating (protocol v2): ${topic}`);
    // reasoning_effort summary (runtime spec §5): printed as the
    // snapshot freezes at run preparation, one line per participant;
    // the same records feed the report's configuration section.
    let effortDiags = [];
    const gatewayProvider = gatewayCreateProvider(config);
    const result = await withAbortSignal(signal, () => withProviderScope(() => deliberateV2(topic, config, {
        onEvent: (e) => console.log(`  [${e}]`),
        scheduler,
        createProvider: gatewayProvider,
        onEffortDiagnostics: (diags) => {
            effortDiags = diags;
            for (const d of diags)
                console.log(formatEffortDiagnostic(d));
        },
    })));
    // An abort that landed as the run returned must not be printed as success.
    throwIfAborted(signal);
    console.log(`\nStatus: ${result.status}`);
    console.log(`Consensus level: ${result.consensus_level ?? '(none)'}`);
    if (result.status === 'completed') {
        console.log(`Selected direction: ${result.selected_direction_id}`);
        console.log(`Material: v${result.material_version} ${result.material_hash}`);
    }
    for (const s of result.phases) {
        console.log(`  ${s.phase}: ${s.status}${s.detail ? ` (${s.detail})` : ''}`);
    }
    if (result.status !== 'completed' && result.block_reason)
        console.log(`Block reason: ${result.block_reason}`);
    if (result.stop_reason)
        console.log(`Stop reason: ${result.stop_reason}`);
    if (result.degraded.length > 0) {
        console.log('Degraded participants (excluded):');
        for (const d of result.degraded)
            console.log(`  - ${d.id}: ${d.reason} ${d.detail ?? ''}`);
    }
    console.log(`\nConclusion:`);
    console.log((result.conclusion || '(no conclusion produced)').slice(0, 800));
    if (result.dissent.length > 0) {
        console.log('Recorded dissent:');
        for (const d of result.dissent)
            console.log(`  - ${d.direction_id}: ${d.rejected_because.slice(0, 200)}`);
    }
    console.log('Open risks (major or blocker, still open):');
    for (const line of openMajorRiskLines(result.risks))
        console.log(`  ${line}`);
    console.log(confirmationTallyLine(result.confirmation_votes, result.status === 'completed' ? { A: result.confirmation.A, W_E: result.confirmation.W_E } : undefined));
    console.log('Information gaps:');
    for (const line of informationGapLines(result.informationGaps, result.gapsBlockConclusion))
        console.log(`  ${line}`);
    console.log(`\nApproved action items (${result.action_items.length}):`);
    for (const a of result.action_items) {
        const verify = a.verification ? ` verify: ${a.verification}` : '';
        console.log(`  [${a.id}] ${a.text.slice(0, 160)} (owner: ${a.owner})${verify}`);
    }
    if (result.parseErrors.length > 0) {
        console.log('\nParse problems (explicit, not silent):');
        for (const e of result.parseErrors)
            console.log(`  ! ${e}`);
    }
    console.log(`\nModel calls made: ${result.callsMade}`);
    const receiptLines = (result.usage ?? []).flatMap((row) => {
        const line = formatLedgerReceipt(row);
        return line ? [line] : [];
    });
    if (receiptLines.length > 0) {
        console.log('\nReceipts (requested / reported; mismatch flagged, unknown never zero):');
        for (const line of receiptLines)
            console.log(`  ${line}`);
    }
    printQuotaPools(config, ledger);
    await printMagpieQuotaStatus(config);
    if (opts.output) {
        writeFileSync(opts.output, JSON.stringify(result, null, 2));
        console.log(`\nJSON saved to ${opts.output}`);
    }
    if (opts.report) {
        writeFileSync(opts.report, renderV2Report(result, effortDiags));
        console.log(`Report saved to ${opts.report}`);
    }
}
const authCommand = program
    .command('auth')
    .description('Manage witan-held credentials (S3 native auth foundation)');
authCommand
    .command('login')
    .description('Sign in with ChatGPT (official SIWC) and store the credential under ~/.witan')
    .option('--credential <id>', 'reauthorize an existing credential with its issued client id')
    .action(async (opts) => {
    const { spawn } = await import('node:child_process');
    const { resolveAuthDir } = await import('./auth/commands.js');
    const { signInWithChatGpt } = await import('./auth/siwc-login.js');
    const { ref, record } = await signInWithChatGpt({
        authDir: resolveAuthDir(),
        credentialId: opts.credential,
        onAuthorizeUrl(url) {
            const parsed = new URL(url);
            if (parsed.searchParams.has('id_token_hint'))
                console.log('Opening the browser to continue with ChatGPT.');
            else
                console.log(`Continue with ChatGPT:\n${url}`);
        },
        openUrl(url) {
            const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
            const child = spawn(command, [url], { stdio: 'ignore', detached: true });
            child.on('error', () => { });
            child.unref();
        },
    });
    console.log(`Stored oauth credential ${ref.id} (profile: ${record.providerProfile}, state: ${record.state})`);
    console.log(`Set the connection auth to mode: credential, scheme: bearer, credential_ref id ${ref.id}`);
});
authCommand
    .command('import')
    .description('Import an externally obtained credential into witan\'s own store (no device-flow UI; secrets are never printed)')
    .requiredOption('--format <format>', 'codex-auth-json | witan-oauth-v1')
    .requiredOption('--file <path>', 'credential file to import')
    .action(async (opts) => {
    const { CredentialStore } = await import('./auth/credential-store.js');
    const { importCredential, resolveAuthDir } = await import('./auth/commands.js');
    if (opts.format !== 'codex-auth-json' && opts.format !== 'witan-oauth-v1') {
        throw new Error(`Unknown auth import format: ${opts.format}`);
    }
    const { ref, record, note } = importCredential(new CredentialStore(resolveAuthDir()), opts.format, opts.file);
    console.log(`Imported credential ${ref.id} (profile: ${record.providerProfile}, state: ${record.state})`);
    console.log(note);
});
authCommand
    .command('add-api-key')
    .description('Store an API key (read from stdin, never from argv)')
    .requiredOption('--provider <profile>', 'provider profile for the key')
    .action(async (opts) => {
    const { CredentialStore } = await import('./auth/credential-store.js');
    const { addApiKey, resolveAuthDir } = await import('./auth/commands.js');
    const chunks = [];
    for await (const chunk of process.stdin)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const { ref, record } = addApiKey(new CredentialStore(resolveAuthDir()), opts.provider, Buffer.concat(chunks).toString('utf8'));
    console.log(`Stored api-key credential ${ref.id} (profile: ${record.providerProfile})`);
});
authCommand
    .command('status')
    .description('Show non-secret credential status (all, or one id)')
    .argument('[id]', 'credential id')
    .action(async (id) => {
    const { CredentialStore } = await import('./auth/credential-store.js');
    const { listCredentials, resolveAuthDir, statusCredential } = await import('./auth/commands.js');
    const store = new CredentialStore(resolveAuthDir());
    if (id) {
        const m = statusCredential(store, id);
        console.log(JSON.stringify(m, null, 2));
        return;
    }
    const { credentials, broken } = listCredentials(store);
    for (const m of credentials) {
        console.log(`${m.id} profile=${m.providerProfile} state=${m.state} version=${m.credentialVersion} refresh=${m.hasRefreshToken ? 'yes' : 'no'}${m.reauthReason ? ` reason=${m.reauthReason}` : ''}`);
    }
    for (const b of broken)
        console.log(`${b} BROKEN (unreadable or invalid record)`);
});
authCommand
    .command('logout')
    .description('Local logout: tombstone a credential (remote revocation is not claimed)')
    .argument('<id>', 'credential id')
    .action(async (id) => {
    const { CredentialStore } = await import('./auth/credential-store.js');
    const { logoutCredential, resolveAuthDir } = await import('./auth/commands.js');
    const m = await logoutCredential(new CredentialStore(resolveAuthDir()), id);
    console.log(`Credential ${m.id} signed out locally (state: ${m.state})`);
});
// parse() drops async action rejections. parseAsync surfaces them here
// so a failed command exits non-zero with the error, not an unhandled rejection.
program.parseAsync().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    if (!process.exitCode)
        process.exitCode = 1;
});
