// Real stdio server with a controlled CLI behind the mock participant. Production
// CLI transports are rejected by zero-tool admission; this exercises cancellation
// after managed processes have already started, including a hung preflight.
import { runMcpServer } from '../mcp/server.ts';
import { JobManager, DELIBERATE_TOOL, DELIBERATION_STATUS_TOOL, jobToResult } from '../mcp/jobs.ts';
import { CliProviderBase } from '../providers/cli/base.ts';
import { MockProvider } from '../providers/mock.ts';
import { appendFileSync } from 'node:fs';

class ControlledCli extends CliProviderBase {
  transport = 'controlled-cli';
  buildArgs() { return []; }
  parseOutput(output) { return output.trim(); }
}
const provider = new ControlledCli({ name: 'a', binary: new URL('./cli-r2.py', import.meta.url).pathname });
const originalChat = MockProvider.prototype.chat;
const originalAvailability = MockProvider.prototype.checkAvailability;
MockProvider.prototype.chat = function (messages, system, options) {
  if (this.name === 'a') return provider.chat(messages, system, options);
  if (['s', 'v', 'd'].includes(this.name)) appendFileSync(process.env.WITAN_CLI_TEST_LOG, JSON.stringify({ kind: 'post-stage', name: this.name }) + '\n');
  return originalChat.call(this, messages, system);
};
MockProvider.prototype.checkAvailability = function (options) {
  return this.name === 'a' ? provider.checkAvailability(options) : originalAvailability.call(this);
};
const manager = new JobManager(() => ({
  version: 1, participants: Object.fromEntries(['a', 'b', 's', 'v', 'd'].map((id) => [id, { transport: 'mock' }])),
  roles: { deliberators: ['a', 'b'], summarizer: 's', verifier: 'v', decider: 'd' }, deliberation: { max_rounds: 1 },
}));
await runMcpServer({
  name: 'controlled-mcp', version: '1',
  tools: [
    { definition: DELIBERATE_TOOL, handler: async (args) => { const job = manager.start(args); return { job_id: job.id }; } },
    { definition: DELIBERATION_STATUS_TOOL, handler: async (args) => jobToResult(manager.get(JobManager.validateStatusArgs(args))) },
  ],
  onLog: (message) => process.stderr.write(message + '\n'),
  onShutdown: async () => { try { await manager.shutdown(); } finally { await provider.dispose(); } },
});
