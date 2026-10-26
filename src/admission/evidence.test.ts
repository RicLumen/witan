import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_KINDS,
  hashCanonicalConfig,
  isAdmissibleProvider,
  verifyEvidenceCapability,
  type EvidenceCapability,
  type EvidenceRecord,
} from './evidence.js';

const impl = 'claude-code@2.1.310:sha256:abc';
const configHash = hashCanonicalConfig({ tools: ['Read'], settings: { blockReadsOutsideWorkingDirectories: true } });
const record = (kind: EvidenceRecord['kind'], overrides: Partial<EvidenceRecord> = {}): EvidenceRecord => ({
  kind,
  implementation: impl,
  configHash,
  issuedAt: 1000,
  ...overrides,
});
const full = (overrides: Partial<EvidenceRecord> = {}): EvidenceCapability => ({
  records: EVIDENCE_KINDS.map((kind) => record(kind, overrides)),
});
const toolFree = { transport: 'mock', toolPolicy: 'disabled' as const };
const cli = { transport: 'claude-code', toolPolicy: 'unknown' as const };

describe('verifyEvidenceCapability', () => {
  it('verifies all three kinds bound to the same implementation + config', () => {
    expect(verifyEvidenceCapability(full())).toEqual({ verified: true });
  });

  it('fails closed on missing evidence', () => {
    expect(verifyEvidenceCapability(undefined).verified).toBe(false);
    expect(verifyEvidenceCapability({ records: [] }).verified).toBe(false);
  });

  it('fails on a missing, duplicated, or unknown kind', () => {
    expect(verifyEvidenceCapability({ records: EVIDENCE_KINDS.slice(0, 2).map((kind) => record(kind)) }).verified).toBe(false);
    expect(verifyEvidenceCapability({ records: [...EVIDENCE_KINDS.map((kind) => record(kind)), record('tool-capability')] }).verified).toBe(false);
    expect(verifyEvidenceCapability({ records: [...EVIDENCE_KINDS.map((kind) => record(kind)), record('bogus' as never)] }).verified).toBe(false);
  });

  it('fails on implementation or config disagreement across kinds', () => {
    const cap = full();
    cap.records[1] = record('session-isolation', { configHash: 'deadbeef' });
    expect(verifyEvidenceCapability(cap).verified).toBe(false);
    const cap2 = full();
    cap2.records[2] = record('runtime-isolation', { implementation: 'other@1:xyz' });
    expect(verifyEvidenceCapability(cap2).verified).toBe(false);
  });

  it('fails on expired evidence and on missing identity binding', () => {
    expect(verifyEvidenceCapability(full({ expiresAt: 999 }), 1000).verified).toBe(false);
    expect(verifyEvidenceCapability(full({ expiresAt: 1001 }), 1000).verified).toBe(true);
    const cap = full();
    cap.records[0] = record('tool-capability', { implementation: '' });
    expect(verifyEvidenceCapability(cap).verified).toBe(false);
  });

  it('hashes canonical config independent of key order', () => {
    expect(hashCanonicalConfig({ b: 1, a: { d: 4, c: 3 } })).toBe(hashCanonicalConfig({ a: { c: 3, d: 4 }, b: 1 }));
    expect(hashCanonicalConfig({ a: 1 })).not.toBe(hashCanonicalConfig({ a: 2 }));
  });
});

describe('isAdmissibleProvider', () => {
  it('admits tool-free transports without evidence', () => {
    expect(isAdmissibleProvider(toolFree as never).verified).toBe(true);
    expect(isAdmissibleProvider({ transport: 'gemini-api', toolPolicy: 'disabled' } as never).verified).toBe(true);
  });

  it('rejects CLI transports without a restricted-read binding, even with evidence', () => {
    // A bare provider object carries no binding: no evidence triple can
    // admit it. This is the P1-1 fix — previously any self-consistent
    // triple admitted any CLI transport, including codex-cli carrying
    // claude-code evidence.
    expect(isAdmissibleProvider(cli as never).verified).toBe(false);
    expect(isAdmissibleProvider(cli as never, full()).verified).toBe(false);
    const sandboxed = { transport: 'codex-cli', toolPolicy: 'sandboxed' } as never;
    expect(isAdmissibleProvider(sandboxed, full()).verified).toBe(false);
    expect(isAdmissibleProvider(sandboxed).verified).toBe(false);
    const verdict = isAdmissibleProvider(cli as never);
    expect(verdict.reason).toBe('evidence');
    expect(verdict.detail).toMatch(/restricted-read/);
  });
});
