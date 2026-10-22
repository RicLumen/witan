#!/usr/bin/env node
/**
 * witan CLI — many models deliberate, one executes.
 */
import { Command } from 'commander';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadConfig, validateConfig, defaultConfigPath } from './config/loader.js';
import { DEFAULT_CONFIG } from './config/types.js';
import { deliberate } from './deliberation/protocol.js';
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
    if (protocol === 'v2') {
        await runDeliberateV2(topic, config, opts);
        return;
    }
    console.log(`Deliberating: ${topic}`);
    const result = await deliberate(topic, config, {
        onEvent: (e) => console.log(`  [${e}]`),
    });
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
    if (opts.output) {
        writeFileSync(opts.output, JSON.stringify(result, null, 2));
        console.log(`\nJSON saved to ${opts.output}`);
    }
    if (opts.report) {
        writeFileSync(opts.report, renderReport(result));
        console.log(`Report saved to ${opts.report}`);
    }
});
program
    .command('doctor')
    .description('Check provider availability (honest about what is checked)')
    .option('-c, --config <path>', 'config file path')
    .action(async (opts) => {
    const { resolveParticipants, withProviderScope } = await import('./providers/factory.js');
    const config = loadConfig(opts.config);
    const ids = [...new Set(Object.keys(config.participants))];
    await withProviderScope(async () => {
        const resolved = await resolveParticipants(ids, config.participants);
        console.log('Availability is preflight only — a passing check does not guarantee');
        console.log('login, subscription tier, or generation quota at call time.\n');
        for (const r of resolved) {
            const mark = r.status.available ? 'OK  ' : 'FAIL';
            console.log(`${mark} ${r.id} (${r.provider.transport}/${r.provider.model || 'default'})`);
            console.log(`      ${r.status.detail ?? r.status.reason ?? ''}`);
        }
    });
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
program
    .command('mcp')
    .description('Start the MCP server over stdio (deliberate / deliberation_status / handoff tools)')
    .option('-c, --config <path>', 'config file path')
    .action(async (opts) => {
    const { runMcpServer } = await import('./mcp/server.js');
    const { JobManager, DELIBERATE_TOOL, DELIBERATION_STATUS_TOOL, jobToResult } = await import('./mcp/jobs.js');
    const { HandoffStore } = await import('./handoff/store.js');
    const { buildHandoffTools } = await import('./handoff/tools.js');
    const configPath = opts.config;
    const manager = new JobManager(() => loadConfig(configPath));
    const handoffStore = new HandoffStore();
    // Validate early so a broken config fails fast instead of per-job.
    validateConfig(loadConfig(configPath));
    await runMcpServer({
        name: 'witan',
        version,
        tools: [
            {
                definition: DELIBERATE_TOOL,
                handler: async (args) => {
                    const job = manager.start(args);
                    return { job_id: job.id, status: job.status, hint: 'poll deliberation_status with this job_id' };
                },
            },
            {
                definition: DELIBERATION_STATUS_TOOL,
                handler: async (args) => {
                    const job = manager.get(JobManager.validateStatusArgs(args));
                    if (!job)
                        throw new Error(`Unknown job_id: ${args.job_id}`);
                    return jobToResult(job);
                },
            },
            ...buildHandoffTools(handoffStore, (id) => manager.get(id)),
        ],
        onLog: (msg) => process.stderr.write(`[witan-mcp] ${msg}\n`),
        onShutdown: () => manager.shutdown(),
    });
});
/** v2 协议的 CLI 输出（v1 的打印逻辑不动）。 */
async function runDeliberateV2(topic, config, opts) {
    const { deliberateV2 } = await import('./consensus/protocol.js');
    const { withProviderScope } = await import('./providers/factory.js');
    console.log(`Deliberating (protocol v2): ${topic}`);
    const result = await withProviderScope(() => deliberateV2(topic, config, {
        onEvent: (e) => console.log(`  [${e}]`),
    }));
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
    console.log(`\nApproved action items (${result.action_items.length}):`);
    for (const a of result.action_items) {
        console.log(`  [${a.id}] ${a.text.slice(0, 160)} (owner: ${a.owner})`);
    }
    if (result.parseErrors.length > 0) {
        console.log('\nParse problems (explicit, not silent):');
        for (const e of result.parseErrors)
            console.log(`  ! ${e}`);
    }
    console.log(`\nModel calls made: ${result.callsMade}`);
    if (opts.output) {
        writeFileSync(opts.output, JSON.stringify(result, null, 2));
        console.log(`\nJSON saved to ${opts.output}`);
    }
    if (opts.report) {
        const lines = [
            `# Deliberation (protocol v2): ${result.topic}`,
            ``,
            `Status: ${result.status}`,
            `Consensus level: ${result.consensus_level ?? '(none)'}`,
            `Material: v${result.status === 'completed' ? result.material_version : '?'} ${result.status === 'completed' ? result.material_hash : ''}`,
            `Participants: ${result.participants.join(', ') || '(none)'}`,
            `Phases: ${result.phases.map((s) => `${s.phase}=${s.status}`).join(', ')}`,
            ``,
            `## Conclusion`, ``, result.conclusion || '(none)', ``,
            `## Action items`, ``,
            ...result.action_items.map((a) => `- [${a.id}] ${a.text} (owner: ${a.owner})`),
            ``,
        ];
        writeFileSync(opts.report, lines.join('\n'));
        console.log(`Report saved to ${opts.report}`);
    }
}
function renderReport(result) {
    const lines = [
        `# Deliberation: ${result.topic}`,
        ``,
        `Status: ${result.status}`,
        `Participants: ${result.participants.join(', ') || '(none)'}`,
        result.degraded.length ? `Excluded: ${result.degraded.map((d) => `${d.id} (${d.reason})`).join(', ')}` : '',
        `Stages: ${result.stages.map((s) => `${s.stage}=${s.status}`).join(', ')}`,
        ``,
    ];
    for (const r of result.rounds) {
        lines.push(`## Round ${r.round}${r.blind ? ' (blind)' : ''}`, '');
        for (const x of r.responses) {
            lines.push(`### ${x.participant}${x.ok ? '' : ' (FAILED: ' + x.error + ')'}`, '', x.text ?? '', '');
        }
    }
    lines.push('## Summary', '', result.summaryMarkdown || '(no summary produced)', '');
    lines.push(`## Verification (${result.verification.status})`, '', result.verification.verifiedConclusion || '(none)', '');
    if (result.verification.issues.length > 0) {
        lines.push('Issues found:', ...result.verification.issues.map((i) => `- ${i}`), '');
    }
    lines.push('## Decision', '', `Decider: ${result.decision.decider} (confidence: ${result.decision.confidence})`, '', result.decision.conclusion || '(none)', '');
    if (result.decision.dissent.length > 0) {
        lines.push('Unresolved dissent:', ...result.decision.dissent.map((d) => `- ${d}`), '');
    }
    lines.push('## Approved action items', '');
    for (const a of result.actionItems) {
        lines.push(`- **[${a.id}] ${a.title}** (owner: ${a.owner})`, `  ${a.detail}`, `  Verify: ${a.verification}`, '');
    }
    if (result.parseErrors.length > 0) {
        lines.push('## Parse problems', '', ...result.parseErrors.map((e) => `- ${e}`), '');
    }
    return lines.join('\n');
}
program.parse();
