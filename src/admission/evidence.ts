/**
 * Restricted-read evidence capability (spec: cli-zero-tool-proof, policy revision).
 *
 * Admission unit is implementation + config, never the whole adapter:
 * a capability verifies only for the exact implementation identity and
 * config hash it was issued against, within its validity window. Passing
 * verification must NOT permanently relabel an adapter as 'disabled', and
 * a 'sandboxed' declaration alone never admits.
 *
 * Three evidence kinds, all required, all bound to the same implementation
 * and config: tool-capability (tools constrained to confined Read),
 * session-isolation (one-shot calls, no cross-call state), runtime-isolation
 * (wrapper/sandbox boundary). Any missing, mismatched, duplicated, unknown,
 * or expired kind fails closed. Details are desensitized by construction:
 * never credentials, sensitive paths, or config originals.
 */
import { createHash } from 'node:crypto';
import type { AIProvider } from '../providers/types.js';

export type EvidenceKind = 'tool-capability' | 'session-isolation' | 'runtime-isolation';

export const EVIDENCE_KINDS: readonly EvidenceKind[] = ['tool-capability', 'session-isolation', 'runtime-isolation'];

export interface EvidenceRecord {
  kind: EvidenceKind;
  /** Implementation identity: transport + binary identity + version. */
  implementation: string;
  /** sha256 of the canonical config JSON (tool args, settings, wrapper version). */
  configHash: string;
  /** Epoch ms. */
  issuedAt: number;
  /** Epoch ms; absent means no expiry (still subject to drift rules). */
  expiresAt?: number;
  /** Desensitized detail only. */
  detail?: string;
}

export interface EvidenceCapability {
  records: EvidenceRecord[];
}

export interface EvidenceVerdict {
  verified: boolean;
  reason?: string;
  detail?: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonicalize(v)]),
    );
  }
  return value;
}

/** Stable sha256 over canonical JSON (sorted keys, recursive). */
export function hashCanonicalConfig(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

/** All three kinds present, same implementation + config, unexpired. Fail-closed on any defect. */
export function verifyEvidenceCapability(capability: EvidenceCapability | undefined, now = Date.now()): EvidenceVerdict {
  if (!capability) return { verified: false, reason: 'evidence', detail: 'restricted-read admission requires verified evidence; none supplied.' };
  const byKind = new Map<EvidenceKind, EvidenceRecord>();
  for (const record of capability.records) {
    if (!EVIDENCE_KINDS.includes(record.kind)) return { verified: false, reason: 'evidence', detail: `unknown evidence kind: ${record.kind}` };
    if (byKind.has(record.kind)) return { verified: false, reason: 'evidence', detail: `duplicate evidence kind: ${record.kind}` };
    if (!record.implementation || !record.configHash) return { verified: false, reason: 'evidence', detail: `evidence kind ${record.kind} lacks implementation or config binding` };
    byKind.set(record.kind, record);
  }
  for (const kind of EVIDENCE_KINDS) {
    const record = byKind.get(kind);
    if (!record) return { verified: false, reason: 'evidence', detail: `missing evidence kind: ${kind}` };
    if (record.expiresAt !== undefined && now >= record.expiresAt) return { verified: false, reason: 'evidence', detail: `expired evidence kind: ${kind}` };
  }
  const [first, ...rest] = EVIDENCE_KINDS.map((kind) => byKind.get(kind)!);
  if (!rest.every((r) => r.implementation === first.implementation && r.configHash === first.configHash)) {
    return { verified: false, reason: 'evidence', detail: 'evidence records disagree on implementation or config.' };
  }
  return { verified: true };
}

/**
 * Admission criterion (spec §8). Tool-free transports (toolPolicy 'disabled',
 * e.g. pure chat APIs and mock) pass by construction. CLI transports pass
 * only with verified restricted-read evidence that matches EXACTLY the
 * implementation + config the provider instance will actually launch with
 * (its restrictedReadBinding). A provider without a binding — direct mode,
 * unresolvable binary, or a transport with no restricted-read mode such as
 * codex-cli — can never be admitted, no matter what evidence is presented:
 * presenting another implementation's evidence (e.g. codex-cli carrying
 * claude-code evidence) fails on the binding mismatch. The verdict binds
 * to the evidence + the actual launch configuration, never to the adapter.
 */
export function isAdmissibleProvider(provider: AIProvider, capability?: EvidenceCapability, now?: number): EvidenceVerdict {
  if (provider.toolPolicy === 'disabled') return { verified: true, detail: 'tool-free transport' };
  const binding = provider.restrictedReadBinding?.();
  if (!binding) {
    return {
      verified: false,
      reason: 'evidence',
      detail: `${provider.transport}: restricted-read admission requires a restricted-read binding (provider not configured for restricted read, or binary unresolvable); no evidence can admit it.`,
    };
  }
  const verdict = verifyEvidenceCapability(capability, now);
  if (!verdict.verified) {
    return {
      verified: false,
      reason: 'evidence',
      detail: `${provider.transport}: restricted-read admission requires verified evidence and session isolation; ${verdict.detail ?? ''}`.trim(),
    };
  }
  const [first] = capability!.records;
  if (first.implementation !== binding.implementation || first.configHash !== binding.configHash) {
    return {
      verified: false,
      reason: 'evidence',
      detail: `${provider.transport}: evidence does not match the provider implementation + config that will actually launch (binding mismatch); refusing admission.`,
    };
  }
  return { verified: true };
}
