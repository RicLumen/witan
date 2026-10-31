/**
 * Markdown reports for `witan deliberate --report`.
 * Pure functions so the CLI and tests share one wording.
 */
import type { DeliberationResult, InformationGap } from './deliberation/output.js';
import { confirmationVoteLines } from './consensus/host.js';
import type { ConfirmationVote, ConsensusActionItem, ConsensusResultV2, RiskRecord } from './consensus/types.js';
import type { EffortDiagnostic } from './models/catalog.js';
import { formatEffortDiagnostic } from './models/catalog.js';

export function informationGapLines(gaps: InformationGap[], block: boolean): string[] {
  const lines = [`gapsBlockConclusion: ${block ? 'true' : 'false'}`];
  if (gaps.length === 0) {
    lines.push('(no information gaps)');
    return lines;
  }
  for (const g of gaps) {
    const source = g.suggested_source ? ` (source: ${g.suggested_source})` : '';
    lines.push(`- [${g.id}] ${g.question} — ${g.why_needed}${source}`);
  }
  return lines;
}

/** Open blocker or major risks. Minor risks stay off this list. */
export function openMajorRisks(risks: Pick<RiskRecord, 'source_risk_id' | 'severity' | 'status' | 'text'>[]): typeof risks {
  return risks.filter((r) => r.status === 'open' && (r.severity === 'major' || r.severity === 'blocker'));
}

export function openMajorRiskLines(risks: Pick<RiskRecord, 'source_risk_id' | 'severity' | 'status' | 'text'>[]): string[] {
  const open = openMajorRisks(risks);
  if (open.length === 0) return ['(none)'];
  return open.map((r) => `- [${r.source_risk_id}] ${r.severity}: ${r.text}`);
}

export function confirmationTallyLine(
  votes: ConfirmationVote[],
  tallied?: { A: number; W_E: number },
): string {
  const accept = votes.filter((v) => v.vote === 'accept').length;
  const reject = votes.filter((v) => v.vote === 'reject').length;
  const abstain = votes.filter((v) => v.vote === 'abstain').length;
  const prefix = tallied ? `tallied A=${tallied.A}/${tallied.W_E}; ` : '';
  return `${prefix}votes: accept ${accept}, reject ${reject}, abstain ${abstain} (of ${votes.length})`;
}

function actionBullet(a: ConsensusActionItem): string {
  const verify = a.verification ? ` — verify: ${a.verification}` : '';
  return `- [${a.id}] ${a.text} (owner: ${a.owner})${verify}`;
}

export function renderV1Report(result: DeliberationResult, effortDiags: EffortDiagnostic[] = []): string {
  const lines: string[] = [
    `# Deliberation: ${result.topic}`,
    ``,
    `Status: ${result.status}`,
    `Participants: ${result.participants.join(', ') || '(none)'}`,
    result.degraded.length ? `Excluded: ${result.degraded.map((d) => `${d.id} (${d.reason})`).join(', ')}` : '',
    `Stages: ${result.stages.map((s) => `${s.stage}=${s.status}`).join(', ')}`,
    ``,
  ];
  const labelRows = Object.entries(result.participantLabels);
  if (labelRows.length > 0) {
    lines.push('## Anonymous labels', '', ...labelRows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, label]) => `- ${label}: ${id}`), '');
  }
  if (effortDiags.length) {
    lines.push('## Configuration (reasoning_effort)', '', ...effortDiags.map((d) => `- ${formatEffortDiagnostic(d)}`), '');
  }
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
  } else {
    lines.push('Issues found:', '(none)', '');
  }
  lines.push('## Information gaps', '', ...informationGapLines(result.informationGaps, result.gapsBlockConclusion), '');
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

export function renderV2Report(result: ConsensusResultV2, effortDiags: EffortDiagnostic[] = []): string {
  const tallied = result.status === 'completed'
    ? { A: result.confirmation.A, W_E: result.confirmation.W_E }
    : undefined;
  const lines = [
    `# Deliberation (protocol v2): ${result.topic}`,
    ``,
    `Status: ${result.status}`,
    `Consensus level: ${result.consensus_level ?? '(none)'}`,
    `Material: v${result.status === 'completed' ? result.material_version : '?'} ${result.status === 'completed' ? result.material_hash : ''}`,
    `Participants: ${result.participants.join(', ') || '(none)'}`,
    `Phases: ${result.phases.map((s) => `${s.phase}=${s.status}`).join(', ')}`,
    ``,
    ...(effortDiags.length ? ['## Configuration (reasoning_effort)', '', ...effortDiags.map((d) => `- ${formatEffortDiagnostic(d)}`), ''] : []),
    `## Conclusion`, ``, result.conclusion || '(none)', ``,
    `## Open risks (major or blocker, still open)`, ``,
    ...openMajorRiskLines(result.risks),
    ``,
    `## Dissent`, ``,
    ...(result.dissent.length
      ? result.dissent.map((d) => `- ${d.direction_id}: ${d.rejected_because}`)
      : ['(none)']),
    ``,
    `## Action items`, ``,
    ...(result.action_items.length ? result.action_items.map(actionBullet) : ['(none)']),
    ``,
    `## Confirmation votes`, ``,
    confirmationTallyLine(result.confirmation_votes, tallied),
    ...(result.confirmation_votes.length ? confirmationVoteLines(result.confirmation_votes) : ['(none)']),
    ``,
    `## Information gaps`, ``,
    ...informationGapLines(result.informationGaps, result.gapsBlockConclusion),
    ``,
  ];
  return lines.join('\n');
}
