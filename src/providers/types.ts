/**
 * Core provider abstraction.
 *
 * A provider is model-agnostic transport + auth. Roles (deliberator, decider,
 * executor, verifier) are assigned to *participants* in config, never hardcoded
 * to a provider. See config/types.ts.
 */

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

/** Availability state of a provider. Never assume a provider is usable. */
export interface ProviderStatus {
  available: boolean;
  /** Machine-readable reason, including no_auth, quota_exhausted, not_installed, no_effort_channel, evidence, error. */
  reason?: string;
  /** Human-readable detail. */
  detail?: string;
}

export interface AIProvider {
  /** Participant-facing name, e.g. 'gpt-main'. */
  readonly name: string;
  /** Underlying transport, e.g. 'codex-cli' | 'gemini-api' | 'openai-compatible'. */
  readonly transport: string;
  /** Model identifier as the transport expects it. */
  readonly model: string;
  /**
   * 工具能力声明（受限读证据准入用，spec §8）：
   * - 'disabled'：可验证的无工具（实现上从不传递 tools 参数，如纯 chat API），
   *   准入时按构造通过；
   * - 'sandboxed'：沙箱/隔离缓解，但模型仍可能调用工具，须持验证证据方可准入；
   * - 'unknown'：未声明。缺省为 'unknown'，CLI 通道无证据时拒绝准入。
   */
  readonly toolPolicy?: 'disabled' | 'sandboxed' | 'unknown';

  /** One actual generation attempt; retries belong to the quota scheduler. */
  chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;

  /**
   * Same attempt, with its receipt (S0 §5). Providers that can observe
   * the upstream response implement it; others leave it undefined and
   * callers use callWithReceipt, which synthesizes an honest
   * unknown-basis receipt from chat(). Never implemented by re-calling
   * chat() a second time: one attempt, one receipt.
   */
  chatWithReceipt?(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<ProviderReply>;

  /** Lightweight check. Must not consume meaningful quota. */
  checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
  /** Release resources owned by this instance after its processes have exited. */
  dispose?(): void | Promise<void>;
  /**
   * Restricted-read evidence binding (spec §8, P1-1): the exact
   * implementation identity + config hash this provider instance will
   * actually launch with, or undefined when the provider is not
   * configured for restricted read (direct mode, or a transport with no
   * restricted-read mode at all, e.g. codex-cli). Admission requires
   * evidence matching this binding exactly; a provider without a binding
   * can never be admitted, no matter what evidence is presented.
   */
  restrictedReadBinding?(): { implementation: string; configHash: string } | undefined;
}

export interface ProviderCallOptions {
  signal?: AbortSignal;
  /**
   * Per-call restricted-read docs (spec §5). When present AND the provider
   * is configured for restricted read, the call runs sandboxed with exactly
   * these docs readable; otherwise ignored (direct mode).
   */
  restrictedRead?: { docs: { name: string; content: string }[]; phase?: string };
  /**
   * Called by restricted-read providers at publish time (before spawn)
   * with the call's snapshot + manifest, so the engine can freeze the
   * call's docs into the pending record for resume verification
   * (spec §6). Ignored by direct providers.
   */
  onCallSnapshot?: (snap: { snapshot: import('../admission/manifest.js').CallSnapshot; manifest: import('../admission/manifest.js').DocumentManifest }) => void;
}

/**
 * Receipt usage (S0 unified API access spec §5): token counts as the
 * receipt reports them. Fields are optional because a receipt may report
 * only some of them; missing stays missing, never zero-filled.
 * `basis` says how the numbers were obtained: 'reported' (upstream
 * reported them), 'estimated' (witan estimated from text), 'unknown'.
 */
export interface ReceiptUsage {
  input?: number;
  output?: number;
  cached?: number;
  reasoning?: number;
  basis: 'reported' | 'estimated' | 'unknown';
}

/**
 * One completed continuation hop. Usage is that hop alone.
 * Absent fields stay absent. The hop does not carry answer text.
 */
export interface ReceiptHop {
  usage: ReceiptUsage;
}

/**
 * Where a receipt came from. 'direct' = the upstream answered witan
 * directly; 'gateway' = the answer came through a gateway (e.g. magpie);
 * 'unknown' = the transport exposes no receipt provenance.
 */
export type ReceiptSource = 'direct' | 'gateway' | 'unknown';

/**
 * One actual attempt's receipt (S0 §5). `reportedModel` is the model
 * field as received: null means the receipt did not report one — it
 * must NOT be backfilled with the requested name. Display may fall
 * back to the requested name, but the fallback value must never be
 * written back into this field. The receipt model is "as reported",
 * never a proof of service identity.
 */
export interface ProviderReceipt {
  requestedModel: string;
  reportedModel: string | null;
  usage: ReceiptUsage;
  responseId?: string;
  source: ReceiptSource;
  /**
   * Upstream sends for this logical attempt (S3 round-1 P1-9): 1
   * normally, 2 after an auth-recovery replay. Absent when the
   * transport cannot observe the send count.
   */
  attempts?: number;
  /**
   * Completed continuation hops, in order. Present when the transport
   * hops. The summed `usage` is not a substitute for this list: a field
   * is summed only when every hop reported it.
   */
  hops?: ReceiptHop[];
  /**
   * Source metadata about the upstream model name (UAA-L05). Independent
   * of `reportedModel` and of `source` — not one status enum.
   * `false` means the metadata proves the upstream omitted the model
   * (display 「上游未报」), even if a gateway still filled `model`.
   * `true` means the metadata proves the upstream supplied it; display
   * then does not say the upstream report is unknown, and does not say
   * 「上游已报」. Absent means there is no such metadata. A `gateway`
   * receipt with this absent is 「上游是否报告未知」.
   */
  upstreamReported?: boolean;
  /**
   * Identity headers the gateway attached (`X-Magpie-Provider` /
   * `X-Magpie-Model`). Gateway-reported, not proof of who served the
   * call, and not a pool verification. Absent when the response had
   * neither header.
   */
  gatewayReported?: { provider?: string; model?: string };
}

/**
 * Chat JSON `upstream_reported`, when it is a boolean. Any other value
 * is not proof the upstream reported or omitted the model.
 */
export function upstreamReportedFrom(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** A generation attempt's text plus its receipt. */
export interface ProviderReply {
  text: string;
  receipt: ProviderReceipt;
}

/**
 * One attempt with its receipt, for any provider. Providers with
 * chatWithReceipt use it; the rest run chat() once and get an honest
 * unknown-basis receipt (requested model known, reported model null,
 * usage unknown). The fallback never re-issues the attempt and never
 * fabricates reported values.
 */
export async function callWithReceipt(
  provider: AIProvider,
  messages: ChatMessage[],
  systemPrompt?: string,
  options?: ProviderCallOptions,
): Promise<ProviderReply> {
  if (provider.chatWithReceipt) return provider.chatWithReceipt(messages, systemPrompt, options);
  const text = await provider.chat(messages, systemPrompt, options);
  return {
    text,
    receipt: {
      requestedModel: provider.model,
      reportedModel: null,
      usage: { basis: 'unknown' },
      source: 'unknown',
    },
  };
}
