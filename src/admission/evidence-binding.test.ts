import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_KINDS,
  isAdmissibleProvider,
  type EvidenceCapability,
  type EvidenceRecord,
} from './evidence.js';
import { ClaudeCodeProvider } from '../providers/cli/claude-code.js';
import { CodexCliProvider } from '../providers/cli/codex.js';

/** Evidence triple bound to exactly the given implementation + config. */
function boundEvidence(implementation: string, configHash: string): EvidenceCapability {
  const record = (kind: EvidenceRecord['kind']): EvidenceRecord => ({ kind, implementation, configHash, issuedAt: 1000 });
  return { records: EVIDENCE_KINDS.map(record) };
}

const restricted = new ClaudeCodeProvider({
  name: 'claude-t',
  binary: '/bin/sh',
  restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir: '/tmp' },
});
const direct = new ClaudeCodeProvider({ name: 'claude-d', binary: '/bin/sh' });
const codex = new CodexCliProvider({ name: 'codex-t', binary: 'codex' });

describe('restricted-read binding admission (P1-1)', () => {
  it('admits a restricted-read provider only with evidence matching its actual binding', () => {
    const binding = restricted.restrictedReadBinding();
    expect(binding).toBeDefined();
    expect(isAdmissibleProvider(restricted, boundEvidence(binding!.implementation, binding!.configHash)).verified).toBe(true);
    expect(isAdmissibleProvider(restricted, boundEvidence('claude-code:/other/binary', binding!.configHash)).verified).toBe(false);
    expect(isAdmissibleProvider(restricted, boundEvidence(binding!.implementation, 'deadbeef')).verified).toBe(false);
  });

  it('rejects direct-mode claude and codex-cli regardless of presented evidence', () => {
    const binding = restricted.restrictedReadBinding()!;
    const claudeEvidence = boundEvidence(binding.implementation, binding.configHash);
    expect(direct.restrictedReadBinding()).toBeUndefined();
    expect(isAdmissibleProvider(direct, claudeEvidence).verified).toBe(false);
    expect(isAdmissibleProvider(codex, claudeEvidence).verified).toBe(false);
    const verdict = isAdmissibleProvider(codex, claudeEvidence);
    expect(verdict.reason).toBe('evidence');
    expect(verdict.detail).toMatch(/binding/);
  });

  it('rejects a provider whose binary cannot be resolved', () => {
    const missing = new ClaudeCodeProvider({
      name: 'claude-m',
      binary: '/definitely/not/a/binary',
      restrictedRead: { proxyUrl: 'http://127.0.0.1:9', homeDir: '/tmp' },
    });
    expect(missing.restrictedReadBinding()).toBeUndefined();
    expect(isAdmissibleProvider(missing, boundEvidence('x', 'y')).verified).toBe(false);
  });
});
