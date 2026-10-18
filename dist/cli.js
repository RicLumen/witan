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
const program = new Command();
program.name('witan').description('Many models deliberate, one executes.').version('0.1.0');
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
    .option('-r, --rounds <n>', 'debate rounds', '3')
    .option('-o, --output <path>', 'write JSON result to path')
    .option('--report <path>', 'write markdown report to path')
    .action(async (topic, opts) => {
    const config = loadConfig(opts.config);
    if (opts.rounds)
        config.deliberation = { ...config.deliberation, max_rounds: parseInt(opts.rounds, 10) };
    validateConfig(config);
    console.log(`Deliberating: ${topic}`);
    const result = await deliberate(topic, config, {
        onEvent: (e) => console.log(`  [${e}]`),
    });
    if (result.degraded.length > 0) {
        console.log('Degraded participants (excluded):');
        for (const d of result.degraded)
            console.log(`  - ${d.id}: ${d.reason} ${d.detail ?? ''}`);
    }
    console.log(`\nDecision (${result.decision.decider}, confidence: ${result.decision.confidence}):`);
    console.log(result.decision.conclusion.slice(0, 800));
    console.log(`\nAction items (${result.actionItems.length}):`);
    for (const a of result.actionItems) {
        console.log(`  [${a.id}] ${a.title} (owner: ${a.owner})`);
    }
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
    .description('Check provider availability')
    .option('-c, --config <path>', 'config file path')
    .action(async (opts) => {
    const { resolveParticipants } = await import('./providers/factory.js');
    const config = loadConfig(opts.config);
    const ids = [...new Set(Object.keys(config.participants))];
    const resolved = await resolveParticipants(ids, config.participants);
    for (const r of resolved) {
        const mark = r.status.available ? 'OK  ' : 'FAIL';
        console.log(`${mark} ${r.id} (${r.provider.transport}/${r.provider.model || 'default'}) ${r.status.detail ?? r.status.reason ?? ''}`);
    }
});
function renderReport(result) {
    const lines = [
        `# Deliberation: ${result.topic}`,
        ``,
        `Participants: ${result.participants.join(', ')}`,
        result.degraded.length ? `Excluded: ${result.degraded.map((d) => `${d.id} (${d.reason})`).join(', ')}` : '',
        ``,
    ];
    for (const r of result.rounds) {
        lines.push(`## Round ${r.round}${r.blind ? ' (blind)' : ''}`, '');
        for (const x of r.responses)
            lines.push(`### ${x.participant}`, '', x.text, '');
    }
    lines.push('## Summary', '', result.summaryMarkdown, '');
    lines.push('## Verification', '', result.verification.verifiedConclusion, '');
    lines.push('## Decision', '', `Decider: ${result.decision.decider} (confidence: ${result.decision.confidence})`, '', result.decision.conclusion, '');
    lines.push('## Action items', '');
    for (const a of result.actionItems) {
        lines.push(`- **[${a.id}] ${a.title}** (owner: ${a.owner})`, `  ${a.detail}`, `  Verify: ${a.verification}`, '');
    }
    return lines.join('\n');
}
program.parse();
