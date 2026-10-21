Reading additional input from stdin...
2026-10-21T11:50:26.095388Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out
2026-10-21T11:50:26.178731Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out
OpenAI Codex v0.163.0
--------
workdir: /home/hatch/workspace/witan
model: gpt-6-astra
provider: openai
approval: never
sandbox: workspace-write [workdir, /tmp, $TMPDIR]
reasoning effort: medium
reasoning summaries: none
session id: 01a15e4c-4cdc-79e2-a93d-57d131e0bcea
--------
user
You are reviewing the implementation of the 'witan models' feature in the witan repo (branch feature/witan-models-impl, latest commit). The spec is docs/guides/witan-models.md — read it first, then review the implementation against it: src/models/catalog.ts, src/models/discovery.ts, src/models/command.ts, src/config/edit.ts, and the changes to src/config/types.ts, src/config/loader.ts, src/cli.ts. Tests: src/models/models.test.ts (299 tests pass, tsc clean). Review for: (1) spec deviations, especially the safety rules — raw-YAML editing must never persist expanded secrets, activation must refuse non-zero-tool transports, invalid reasoning_effort must warn + fall back (never silently pass through), quota_group inheritance; (2) bugs and edge cases (duplicate selections, id collisions, partial failures, atomicity); (3) acceptance criteria (spec section 验收标准 1-8) that are claimed but not actually met or not tested. Output prioritized findings (P1/P2/P3) with concrete fixes, terse. Do not modify any files.
warning: Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime.
codex
I’ll read the spec first, then review the implementation and tests for safety gaps, edge cases, and unmet acceptance criteria. I won’t modify files.
exec
/bin/bash -lc 'cat docs/guides/witan-models.md' in /home/hatch/workspace/witan
 succeeded in 0ms:
---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-10-21
applies_to: release/v0.4
---

# Spec：`witan models` 模型发现 + 多选参与者

> 本 spec 对应 [ROADMAP](../../ROADMAP.md)「尚未实现的产品工作」第 1 项；思考强度部分落实路线图「模型思考强度可调」一条（原生档位透传设计，2026-10-20 定稿）的发现与配置侧。
> 评审：astra（medium）R1，9 条意见（4 P1 / 4 P2 / 1 P3）已全部并入本版。

## 目标

provider 登录/API 配好后，一条命令列出每家可用模型（含可用性与审议准入状态），用户多选组成合议参与者集合并落盘到配置。这是本地软件本体的核心 UX。

## 核心概念（R1 P1-1 补）

- **连接档案（source）**：一组连接设置 = transport + endpoint（base_url）+ 凭据引用（未展开的 `${ENV_VAR}` 或 key 引用）。当前配置没有独立的 provider 注册表，连接档案从**已有 participant 条目**派生：每个已有 participant 的连接设置即一个 source，id 取该 participant 名。
- **候选（candidate）**：从某个 source 发现的一个模型，尚未写入配置。
- **激活（activation）**：把候选写入 participants 并指派到 roles 的动作。与「保存候选」严格分离（见下）。

## 范围

- `witan models`：按 source 列出可用模型（发现层）
- 多选：交互式（需 TTY）或 `--models` 非交互直传；分两步——保存候选为 participant、激活到 roles
- 模型能力目录：随包元数据，标注原生 `reasoning_effort` 选项等；只做**标注富化**，不是白名单
- 配额：新建 participant 继承其 source 的 `quota_group`（R1 P1-3）

## 非目标

- 网关适配（magpie/cc-switch 式订阅中转）：backlog
- MCP `list_models` 工具：后续项，本期只做 CLI
- 自建 key 管理、key 明文落盘：凭据只以引用形式存在于配置
- 会话式 GUI：不做
- `reasoning_effort` 的**运行时请求编码**（把档位真正发给各 provider）：属于路线图「思考强度」本项，本 spec 只做发现展示、配置字段、存储与校验；CLI 须如实标注该预设在运行时编码落地前不生效
- 跨进程的剩余额度断言：配额账本是进程内的，本命令不承诺读到其他进程的实时余额（R1 P1-3）

## 设计

### 发现层（R1 P2-6 重写）

每个 transport 实现统一的发现接口，返回**带类型的结果**，按 source 隔离失败（一家失败不影响其他家）：

结果状态：`ok`（枚举成功）/ `no_auth`（如 Gemini 403、OpenAI 401）/ `enumeration_unavailable`（403/404/405 等枚举不可用，回落目录已知模型并标注「未实时验证」）/ `error`（网络/超时，带原因）。发现全程**零生成调用**，不消耗生成配额。枚举成功 ≠ 可生成，输出中分开标注。

| transport | 发现方式 |
| --- | --- |
| `openai-compatible` | `GET /models` |
| `gemini-api` | SDK models-list（REST，不走生成 ping） |
| `codex-cli` / `claude-code` | 无可靠枚举接口：用能力目录列出已知模型，标注「目录数据，未实时验证」 |
| `mock` | 固定列表，离线测试用 |

### 模型能力目录（R1 P3-9 修正）

- 位置：随包静态数据（如 `src/models/catalog.ts`），按 `transport + model id` 索引
- 字段：`reasoning_effort_options`（原生档位列表，如 GPT 的 low/medium/high/xhigh/max/ultra、Gemini 的三档；不支持则为空，**未知则标 unknown，与「不支持」区分**）、`free_tier`（按 source/账号维度判断：yes/no/unknown，模型本身不单独决定免费与否）
- 发现结果 = 实时枚举结果 **∪** 目录标注富化；枚举到目录外的新模型照常列出，只是无标注

### 保存候选与激活（R1 P1-2、P2-7 重写）

1. **保存**：选中的候选写为 participant 条目，继承 source 的连接设置（endpoint + 凭据引用，**不展开**）与 `quota_group`；同名/别名冲突按「source 名 + 模型」复合 id 消解（如 `gpt-main/gpt-6.1-sol`），保证选择 id 无歧义（R1 P1-1）。
2. **激活**：显式动作（交互确认或 `--activate`）。激活必须：更新 `roles.deliberators`、解析齐全部必需角色（decider/summarizer/verifier 的指派或沿用）、对**完整配置**做一次校验，通过才落盘。
3. **准入**：未通过零工具准入的 participant（如 CLI transport）**可以保存为候选，但禁止激活**到任何角色；交互与非交互路径行为一致，并有测试断言 v1/v2 绝不经被禁 transport 生成。

### 思考强度（配置侧）

- participant 新增可选字段 `reasoning_effort`；交互选择时展示该模型目录中的原生选项供选档，存**原生值**（如 `xhigh`），不做归一化映射
- 配置加载/切换模型时校验档位是否在原生选项内；无效则告警 + 回落该模型默认档，不硬传、不静默
- 与协议开销参数 `effort`（轮数）在命名与输出上明确区分

### 配置写入（R1 P1-4 重写）

- 编辑**原始 YAML 源文件**（文本/AST 级），不序列化 `loadConfig()` 的展开结果——`${ENV_VAR}` 引用、注释、未涉及字段**逐字节保留**
- 写入流程：内存中完成修改 → 全量校验 → 临时文件 + 原子替换；失败/取消时原文件完好无损
- 支持 `-c/--config <path>` 指定配置文件（与 deliberate/doctor 一致）

### CLI 行为（R1 P2-8 补齐）

- 默认（无写参数）= **只读列表模式**：只列出，不写配置
- 交互多选需 TTY；非 TTY 且未给 `--models` 时只列表并以明确提示退出
- `--models <source/model,...>` 非交互保存；`--activate` 随附激活
- `--json` 输出机器可读结果（结构在实现时定版并写入 guide）
- 退出码：全部 source 失败 = 非零；部分失败 = 零但输出标注

## 验收标准

1. 配置两个 API source（openai-compatible + gemini-api）时无报错列出两家模型；一家 `no_auth` 时明确标注且另一家不受影响；发现过程零生成调用
2. 保存 ≥2 个候选后，激活更新 `roles.deliberators` 为所选集合；用带脚本化结构回复的测试夹具（非普通 mock 固定文本）验证 `deliberate` 以**实际被调用的 participant id** 跑完一轮
3. 配置写入前后 diff 只包含目标 participants/roles；`${ENV_VAR}` 引用保持未展开原文；写入失败或中途取消时原文件字节不变
4. 新 participant 继承 source 的 `quota_group`；两个同源别名共享较严的限额（沿用现有调度器语义测试）
5. 目录内模型的原生 `reasoning_effort` 选项在输出中可见；存入无效档位时加载给出告警 + 回落，不崩溃；目录外模型显示 unknown 而非「不支持」
6. 未准入 participant 可保存、激活被拒（交互/非交互一致），且有断言其不产生任何生成调用
7. 同一 model id 出现在两个不同 source（不同 endpoint/账号）时，选择 id 无歧义、可分别保存与激活
8. 离线回归：mock transport 全流程可测；新增单测覆盖目录富化、配置源级写入、档位校验、准入拒绝、配额继承

exec
/bin/bash -lc "cat /home/hatch/.codex/plugins/cache/openai-curated-remote/cloud-environment/0.1.2/skills/runtime/SKILL.md; rg --files -g AGENTS.md -g '"'!node_modules'"' -g '"'!vendor'"'" in /home/hatch/workspace/witan
 exited 1 in 9ms:
---
name: cloud-environment-runtime
description: Read at the start of work in a managed cloud environment. Inspect network policy and configured credentials; build and run Docker containers with the session proxy and CA trust; use Tailscale VPN access, configure TCP forwarding, and diagnose access failures.
---

Read this skill at the start of work in a managed cloud environment, including
resumed work. Before building or running Docker containers, read
[Docker in Docker](references/docker.md) and follow its proxy and CA guidance.

Use `cloud_environment.environment_status` at the start of work in a managed cloud
environment and when diagnosing network or authentication failures. It takes no
arguments. The runtime selects the instance and checks access as the task's actor.
The result describes the thread's managed instance; it does not describe extra
attached environments or the latest editable configuration draft.

Before network work, read [Cloud environment networking](references/networking.md)
and inspect the selected executor's `/etc/codex/network-policy.json`. If the
supported policy snapshot reports `vpn_configured: true`, also read
[Tailscale VPN access](references/vpn.md). The flag indicates configuration,
not VPN health. Also read the VPN reference when explicitly diagnosing VPN access,
even if the flag is missing or false. `environment_status` reports HTTP policy
and credential readiness, not TCP grants or VPN health.

Use the returned network policy, secret bindings, runtime variable names, and
outbound identity aliases to plan commands. Do not print credential values, dump
the process environment, or inspect secret files to discover their contents.
A configured variable may hold a proxy placeholder; that alone does not mean its
credential is missing. Use the configured SDK or CLI normally.

Treat desired configuration and observed readiness separately. Require
`observations_current: true` and the individual state `ready` before treating a
secret, runtime variable, or outbound identity as ready. Network policy is applied
only when its current state is `enforced`. Missing or any other states, including
`skipped` and `unsupported`, do not establish readiness. Recheck after setup
completes. Ready observations describe setup, not guaranteed authorization for
every remote API call. Diagnose the actual command's error too.

For CLI or SDK profile selection, read the worker's non-secret JSON manifest at
`OIC_MANIFEST_PATH`, if present. Version 1 contains a `connections` list. Select
the entry whose `alias` matches the identity needed for the task; `is_default`
identifies the provider's default, not necessarily the intended identity. Use the
selected entry's fields to set these environment variables for that command only:

| `provider_kind` | Environment variable ← manifest field |
| --- | --- |
| `azure` | `IDENTITY_ENDPOINT` ← `identity_endpoint`; `AZURE_CONFIG_DIR` ← `config_dir` |
| `aws` | `AWS_PROFILE` ← `alias`; `AWS_CONFIG_FILE` ← `config_file` |
| `gcp` | `CLOUDSDK_CONFIG` ← `config_dir`; `CLOUDSDK_ACTIVE_CONFIG_NAME` ← `configuration_name`; `GOOGLE_APPLICATION_CREDENTIALS` ← `credentials_file` |

Preserve the inherited runtime authentication headers and guard variables. Use
credential file paths as selectors without reading or printing their contents.
Do not invent aliases, replace injected credentials, or start interactive login
merely because a token is not visible. Inspect the entry's `setup` outcome when
diagnosing CLI failures; a warning does not establish successful CLI setup. If
the manifest version, required entry, or selector fields are unavailable or
unsupported, report the missing setup instead of silently using another identity.

This plugin reads runtime context. Configuration changes require the environment
configuration workflow and its user review. If the tool reports no attached
managed environment, do not reuse an instance ID or readiness result from a prior
turn.

exec
/bin/bash -lc 'git status --short; git branch --show-current; git log -1 --oneline; cat src/models/catalog.ts src/models/discovery.ts src/models/command.ts' in /home/hatch/workspace/witan
 succeeded in 33ms:
?? scratch/
feature/witan-models-impl
3d16033 feat: witan models — discovery, candidate save, role activation (spec docs/guides/witan-models.md)
/**
 * Model capabilities catalog.
 *
 * Witan-maintained static metadata, shipped with the package. The catalog
 * ANNOTATES discovery results; it is not a whitelist — models discovered
 * live but absent here are listed normally, with capabilities "unknown".
 *
 * "Unknown" and "unsupported" are different states and must never be
 * conflated: unknown means we have no verified data for that
 * model/transport combination; unsupported means a verified empty option
 * list.
 *
 * reasoning_effort values are the model's NATIVE option values (e.g.
 * GPT's low/medium/high/xhigh/max/ultra). Witan stores and passes them
 * through unchanged — no normalized scale, no mapping table.
 */

export interface CatalogEntry {
  /** Native reasoning-effort option values. Empty array = verified unsupported. Undefined (no entry) = unknown. */
  reasoningEffortOptions: string[];
  /** The model's own default when the parameter is omitted, if verified. */
  defaultEffort?: string;
  note?: string;
}

const CATALOG: Record<string, CatalogEntry> = {
  // Codex CLI (ChatGPT subscription). Options per the CLI's model
  // configuration as observed 2026-10; CLI transports have no live model
  // enumeration, so the catalog is also their discovery source.
  'codex-cli:gpt-6.1-sol': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login',
  },
  'codex-cli:gpt-6-sol': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login',
  },
  'codex-cli:gpt-6-luna': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login',
  },
  'codex-cli:gpt-6-astra': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    note: 'via Codex CLI subscription login; consumes quota very fast',
  },
  // OpenAI API models reachable through the openai-compatible transport.
  'openai-compatible:gpt-6.1-sol': {
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  },
  // Gemini API: three thinking tiers exposed by the API surface witan uses.
  'gemini-api:gemini-3.8-flash': {
    reasoningEffortOptions: ['low', 'medium', 'high'],
    note: 'free-tier eligible on AI Studio keys (account-dependent)',
  },
  'gemini-api:gemini-3.8-pro': {
    reasoningEffortOptions: ['low', 'medium', 'high'],
    note: 'no free quota on AI Studio free tier',
  },
  // Mock transport: deterministic test double.
  'mock:mock': { reasoningEffortOptions: [] },
};

/** Look up catalog metadata. Undefined = unknown (NOT unsupported). */
export function lookupCatalog(transport: string, model: string): CatalogEntry | undefined {
  return CATALOG[`${transport}:${model}`];
}

/** All model ids the catalog knows for a transport (catalog-only discovery). */
export function catalogModelsForTransport(transport: string): string[] {
  return Object.keys(CATALOG)
    .filter((k) => k.startsWith(`${transport}:`))
    .map((k) => k.slice(transport.length + 1));
}

export type EffortResolution =
  | { state: 'unset' }
  | { state: 'ok'; requested: string; effective: string }
  | { state: 'unverified'; requested: string; effective: string; warning: string }
  | { state: 'invalid'; requested: string; effective?: string; warning: string };

/**
 * Resolve a participant's configured reasoning_effort against the catalog.
 * Invalid values are never passed through silently: the effective setting
 * falls back to omitting the parameter (provider default).
 */
export function resolveReasoningEffort(transport: string, model: string | undefined, requested?: string): EffortResolution {
  if (requested === undefined) return { state: 'unset' };
  const entry = model ? lookupCatalog(transport, model) : undefined;
  if (!entry) {
    return {
      state: 'unverified',
      requested,
      effective: requested,
      warning: `reasoning_effort "${requested}" cannot be verified for ${transport}/${model ?? '(default model)'} (not in catalog); kept as configured`,
    };
  }
  if (entry.reasoningEffortOptions.length === 0) {
    return {
      state: 'invalid',
      requested,
      warning: `reasoning_effort "${requested}" set but ${transport}/${model} does not support reasoning effort; the parameter will be omitted (provider default applies)`,
    };
  }
  if (!entry.reasoningEffortOptions.includes(requested)) {
    return {
      state: 'invalid',
      requested,
      warning: `reasoning_effort "${requested}" is not a native option for ${transport}/${model} (options: ${entry.reasoningEffortOptions.join(', ')}); the parameter will be omitted (provider default applies)`,
    };
  }
  return { state: 'ok', requested, effective: requested };
}
/**
 * Model discovery: per-source model listing with typed results.
 *
 * A "source" is a connection profile derived from an existing participant
 * entry (transport + endpoint + credentials). Discovery NEVER makes a
 * generation call — only model-list endpoints and local catalog data.
 * Failures are isolated per source: one bad source does not affect others.
 */
import OpenAI from 'openai';
import type { ParticipantConfig, WitanConfig } from '../config/types.js';
import type { ProviderStatus } from '../providers/types.js';
import { createProvider } from '../providers/factory.js';
import { catalogModelsForTransport, lookupCatalog, type CatalogEntry } from './catalog.js';

export type DiscoveryStatus = 'ok' | 'no_auth' | 'enumeration_unavailable' | 'error';
export type FreeTier = 'yes' | 'unknown';

export interface SourceProfile {
  id: string;
  transport: string;
  baseUrl?: string;
  /** Expanded key, used for network calls only. Never written back to disk. */
  apiKey?: string;
  quotaGroup?: string;
  freeTier: FreeTier;
}

export interface DiscoveredModel {
  source: string;
  model: string;
  /** True when the model came from a live enumeration; false for catalog fallback. */
  verified: boolean;
  catalog?: CatalogEntry;
}

export interface SourceDiscovery {
  source: string;
  transport: string;
  status: DiscoveryStatus;
  detail?: string;
  /** Zero-tool deliberation admission for this source's transport. */
  admitted: boolean;
  freeTier: FreeTier;
  models: DiscoveredModel[];
}

interface ListerResult {
  status: DiscoveryStatus;
  detail?: string;
  models?: string[];
}

/** Transport listers, injectable for tests. */
export interface TransportListers {
  openaiCompatible(profile: SourceProfile): Promise<ListerResult>;
  gemini(profile: SourceProfile): Promise<ListerResult>;
  cliStatus(profile: SourceProfile): Promise<ProviderStatus>;
}

const TIMEOUT_MS = 15000;

export const defaultListers: TransportListers = {
  async openaiCompatible(profile) {
    if (!profile.apiKey) return { status: 'no_auth', detail: 'API key not configured' };
    try {
      const client = new OpenAI({ apiKey: profile.apiKey, baseURL: profile.baseUrl, maxRetries: 0 });
      const page = await client.models.list({ signal: AbortSignal.timeout(TIMEOUT_MS) });
      const models = page.data.map((m) => m.id).filter(Boolean).sort();
      return { status: 'ok', models };
    } catch (err) {
      const status = (err as { status?: number }).status;
      const msg = ((err as Error).message ?? '').slice(0, 200);
      if (status === 401) return { status: 'no_auth', detail: msg };
      if (status === 403 || status === 404 || status === 405) {
        return { status: 'enumeration_unavailable', detail: `model enumeration unavailable (HTTP ${status})` };
      }
      if (status === 429) return { status: 'error', detail: `rate limited during discovery (HTTP 429)` };
      return { status: 'error', detail: msg };
    }
  },

  async gemini(profile) {
    if (!profile.apiKey) return { status: 'no_auth', detail: 'API key not configured' };
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(profile.apiKey)}`,
        { signal: AbortSignal.timeout(TIMEOUT_MS) }
      );
      if (res.status === 400 || res.status === 403) {
        return { status: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
      }
      if (res.status === 429) return { status: 'error', detail: 'rate limited during discovery (HTTP 429)' };
      if (!res.ok) return { status: 'error', detail: `models list HTTP ${res.status}` };
      const body = (await res.json()) as { models?: { name?: string }[] };
      const models = (body.models ?? [])
        .map((m) => (m.name ?? '').replace(/^models\//, ''))
        .filter(Boolean)
        .sort();
      return { status: 'ok', models };
    } catch (err) {
      return { status: 'error', detail: (err as Error).message?.slice(0, 200) };
    }
  },

  async cliStatus(profile) {
    const provider = createProvider(profile.id, {
      transport: profile.transport,
      api_key: profile.apiKey,
      base_url: profile.baseUrl,
    });
    try {
      return await provider.checkAvailability();
    } finally {
      await provider.dispose?.();
    }
  },
};

/** Derive one source profile per configured participant. */
export function deriveSources(config: WitanConfig): SourceProfile[] {
  return Object.entries(config.participants).map(([id, p]) => ({
    id,
    transport: p.transport,
    baseUrl: p.base_url,
    apiKey: p.api_key,
    quotaGroup: p.quota_group,
    freeTier: p.free_tier ? 'yes' : 'unknown',
  }));
}

/** Zero-tool admission for a transport, via its provider's declared toolPolicy. */
export function transportAdmitted(profile: SourceProfile): boolean {
  try {
    const provider = createProvider(profile.id, {
      transport: profile.transport,
      api_key: profile.apiKey,
      base_url: profile.baseUrl,
    });
    return provider.toolPolicy === 'disabled';
  } catch {
    return false;
  }
}

function annotate(source: string, transport: string, models: string[], verified: boolean): DiscoveredModel[] {
  return models.map((model) => ({
    source,
    model,
    verified,
    catalog: lookupCatalog(transport, model),
  }));
}

export async function discoverSource(
  profile: SourceProfile,
  listers: TransportListers = defaultListers
): Promise<SourceDiscovery> {
  const base = {
    source: profile.id,
    transport: profile.transport,
    admitted: transportAdmitted(profile),
    freeTier: profile.freeTier,
  };
  switch (profile.transport) {
    case 'openai-compatible': {
      const r = await listers.openaiCompatible(profile);
      if (r.status === 'ok') {
        return { ...base, status: 'ok', models: annotate(profile.id, profile.transport, r.models ?? [], true) };
      }
      if (r.status === 'enumeration_unavailable') {
        // Fall back to catalog-known models, clearly marked unverified.
        const known = catalogModelsForTransport(profile.transport);
        return {
          ...base,
          status: 'enumeration_unavailable',
          detail: r.detail,
          models: annotate(profile.id, profile.transport, known, false),
        };
      }
      return { ...base, status: r.status, detail: r.detail, models: [] };
    }
    case 'gemini-api': {
      const r = await listers.gemini(profile);
      if (r.status === 'ok') {
        return { ...base, status: 'ok', models: annotate(profile.id, profile.transport, r.models ?? [], true) };
      }
      return { ...base, status: r.status, detail: r.detail, models: [] };
    }
    case 'codex-cli':
    case 'claude-code': {
      // No reliable live enumeration: catalog is the source of truth,
      // binary status comes from the provider's own availability check.
      const known = catalogModelsForTransport(profile.transport);
      let status: DiscoveryStatus = 'ok';
      let detail: string | undefined = 'catalog data, not verified live';
      try {
        const s = await listers.cliStatus(profile);
        if (!s.available) {
          status = 'error';
          detail = s.detail ?? s.reason ?? 'CLI unavailable';
        }
      } catch (err) {
        status = 'error';
        detail = (err as Error).message?.slice(0, 200);
      }
      return { ...base, status, detail, models: annotate(profile.id, profile.transport, known, false) };
    }
    case 'mock':
      return { ...base, status: 'ok', models: annotate(profile.id, profile.transport, ['mock'], true) };
    default:
      return { ...base, status: 'error', detail: `unsupported transport "${profile.transport}"`, models: [] };
  }
}

/** Discover all sources; per-source failures never abort the whole run. */
export async function discoverAll(
  config: WitanConfig,
  listers: TransportListers = defaultListers
): Promise<SourceDiscovery[]> {
  const results: SourceDiscovery[] = [];
  for (const profile of deriveSources(config)) {
    try {
      results.push(await discoverSource(profile, listers));
    } catch (err) {
      results.push({
        source: profile.id,
        transport: profile.transport,
        status: 'error',
        detail: (err as Error).message?.slice(0, 200),
        admitted: false,
        freeTier: profile.freeTier,
        models: [],
      });
    }
  }
  return results;
}
/**
 * `witan models` command: discovery listing, candidate saving, activation.
 *
 * Modes:
 * - default: read-only listing (table, or --json for machines)
 * - --models a/b,c/d[@effort]: save selected candidates as participants
 * - --activate: additionally assign the saved set to roles
 * - interactive (TTY, no --models): numbered multi-select prompts
 *
 * Saving edits the raw YAML source (env references stay unexpanded);
 * activation is refused for transports that fail zero-tool admission.
 */
import { createInterface } from 'node:readline/promises';
import type { WitanConfig, ParticipantConfig, RolesConfig } from '../config/types.js';
import { loadConfig } from '../config/loader.js';
import { readRawConfig, rawParticipant, inheritConnection, editConfigText, writeConfigAtomic, type RawConfigFile } from '../config/edit.js';
import { discoverAll, type SourceDiscovery, type DiscoveredModel } from './discovery.js';
import { resolveReasoningEffort } from './catalog.js';

export interface ModelsCommandOptions {
  config?: string;
  json?: boolean;
  models?: string;
  activate?: boolean;
}

interface Selection {
  source: string;
  model: string;
  effort?: string;
}

const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_-]+/g, '-');

/** Participant id for a selection: reuse the source id for its own model. */
export function participantIdFor(raw: Record<string, unknown>, sel: Selection): string {
  const sourceEntry = rawParticipant(raw, sel.source);
  if (sourceEntry && (sourceEntry.model === sel.model || sourceEntry.model === undefined)) {
    return sel.source;
  }
  return `${sel.source}-${sanitize(sel.model)}`;
}

export function parseSelections(spec: string): Selection[] {
  return spec.split(',').map((part) => {
    const trimmed = part.trim();
    const [head, effort] = trimmed.split('@');
    const slash = head.indexOf('/');
    if (slash <= 0 || slash === head.length - 1) {
      throw new Error(`Invalid selection "${trimmed}": expected <source>/<model>[@<effort>]`);
    }
    return { source: head.slice(0, slash), model: head.slice(slash + 1), effort: effort || undefined };
  }).filter((s) => s.model.length > 0);
}

export async function runModelsCommand(opts: ModelsCommandOptions): Promise<void> {
  const config: WitanConfig = loadConfig(opts.config);
  let rawFile: RawConfigFile | null = null;
  try {
    rawFile = readRawConfig(opts.config);
  } catch {
    rawFile = null; // listing still works from defaults; saving will refuse
  }
  const discoveries = await discoverAll(config);

  let selections: Selection[] = [];
  if (opts.models) {
    selections = parseSelections(opts.models);
  }

  let interactive = false;
  let activate = opts.activate === true;
  if (!opts.models && !opts.json && process.stdin.isTTY) {
    interactive = true;
    const picked = await interactiveSelect(discoveries);
    selections = picked.selections;
    activate = picked.activate;
  }

  let saved: Record<string, ParticipantConfig> | undefined;
  let roles: RolesConfig | undefined;
  const warnings: string[] = [];

  if (selections.length > 0) {
    if (!rawFile) {
      throw new Error('No config file to write to. Run `witan init` first, then configure your providers.');
    }
    const result = buildSave(rawFile, discoveries, selections, activate, config);
    saved = result.saved;
    roles = result.roles;
    warnings.push(...result.warnings);
    const newText = editConfigText(rawFile.text, { upsertParticipants: saved, roles });
    writeConfigAtomic(rawFile.path, newText);
  }

  if (opts.json) {
    console.log(JSON.stringify({
      sources: discoveries.map(toJsonSource),
      ...(saved ? { saved: Object.keys(saved) } : {}),
      ...(roles ? { roles } : {}),
      ...(warnings.length ? { warnings } : {}),
    }, null, 2));
  } else {
    if (!saved) printTable(discoveries);
    if (!opts.models && !interactive && !process.stdin.isTTY) {
      console.log('\n(non-interactive terminal: listing only. Use --models <source>/<model>,... to save, --activate to assign roles.)');
    }
    for (const w of warnings) console.log(`  ! ${w}`);
    if (saved) {
      console.log(`\nSaved participants: ${Object.keys(saved).join(', ')}`);
      if (roles) {
        console.log(`Roles: deliberators=[${roles.deliberators.join(', ')}], decider=${roles.decider}, summarizer=${roles.summarizer}, verifier=${roles.verifier}`);
      } else {
        console.log('(saved as candidates only — not activated into roles)');
      }
    }
    const freeSources = discoveries.filter((d) => d.freeTier === 'yes');
    if (freeSources.length > 0) {
      console.log('\nNote: free-tier sources are flagged in config. Free-tier inputs may be used by the provider to improve their products — do not deliberate unpublished material on them unknowingly.');
    }
  }

  // Exit code: non-zero only when discovery found nothing usable at all.
  const anyModels = discoveries.some((d) => d.models.length > 0);
  if (!anyModels) process.exitCode = 1;
}

function toJsonSource(d: SourceDiscovery) {
  return {
    source: d.source,
    transport: d.transport,
    status: d.status,
    detail: d.detail,
    admitted_zero_tool: d.admitted,
    free_tier: d.freeTier,
    models: d.models.map((m: DiscoveredModel) => ({
      model: m.model,
      verified: m.verified,
      reasoning_effort_options: m.catalog ? m.catalog.reasoningEffortOptions : null,
      note: m.catalog?.note,
    })),
  };
}

function printTable(discoveries: SourceDiscovery[]): void {
  console.log('Model discovery (no generation calls made). Enumeration success does not');
  console.log('guarantee generation availability.\n');
  for (const d of discoveries) {
    const status = d.status === 'ok' ? 'OK  ' : d.status.toUpperCase().slice(0, 4);
    console.log(`${status} ${d.source} (${d.transport})${d.admitted ? '' : '  [not admitted for deliberation: zero-tool policy]'}${d.freeTier === 'yes' ? '  [free tier]' : ''}`);
    if (d.detail) console.log(`      ${d.detail}`);
    for (const m of d.models) {
      const effort = m.catalog
        ? (m.catalog.reasoningEffortOptions.length > 0
          ? `effort: ${m.catalog.reasoningEffortOptions.join('/')}`
          : 'effort: unsupported')
        : 'effort: unknown';
      console.log(`      - ${d.source}/${m.model}${m.verified ? '' : ' (catalog, unverified)'}  [${effort}]${m.catalog?.note ? `  ${m.catalog.note}` : ''}`);
    }
    if (d.models.length === 0) console.log('      (no models)');
  }
}

function buildSave(
  rawFile: RawConfigFile,
  discoveries: SourceDiscovery[],
  selections: Selection[],
  activate: boolean,
  config: WitanConfig
): { saved: Record<string, ParticipantConfig>; roles?: RolesConfig; warnings: string[] } {
  const warnings: string[] = [];
  const saved: Record<string, ParticipantConfig> = {};
  const bySource = new Map(discoveries.map((d) => [d.source, d]));

  for (const sel of selections) {
    const disc = bySource.get(sel.source);
    if (!disc) throw new Error(`Unknown source "${sel.source}" (not a configured participant)`);
    if (!disc.models.some((m) => m.model === sel.model)) {
      throw new Error(`Model "${sel.model}" was not discovered for source "${sel.source}"`);
    }
    const sourceRaw = rawParticipant(rawFile.raw, sel.source);
    if (!sourceRaw) throw new Error(`Source "${sel.source}" missing from raw config`);
    const id = participantIdFor(rawFile.raw, sel);
    const existing = rawParticipant(rawFile.raw, id);
    if (existing && existing.transport === sourceRaw.transport && existing.model !== undefined && existing.model !== sel.model) {
      throw new Error(`Participant id "${id}" already exists with model "${existing.model}"; rename it manually before saving "${sel.model}" under the same id`);
    }
    const entry = inheritConnection(sourceRaw);
    entry.model = sel.model;
    if (sel.effort !== undefined) entry.reasoning_effort = sel.effort;
    const resolution = resolveReasoningEffort(entry.transport, entry.model, entry.reasoning_effort);
    if (resolution.state === 'invalid' || resolution.state === 'unverified') {
      warnings.push(`${id}: ${resolution.warning}`);
      if (resolution.state === 'invalid') delete entry.reasoning_effort;
    }
    saved[id] = entry;
  }

  let roles: RolesConfig | undefined;
  if (activate) {
    const ids = Object.keys(saved);
    const blocked = ids.filter((id) => {
      const sel = selections.find((s) => participantIdFor(rawFile.raw, s) === id);
      return sel ? bySource.get(sel.source)?.admitted !== true : true;
    });
    if (blocked.length > 0) {
      throw new Error(
        `Activation refused: ${blocked.join(', ')} — their transports do not meet zero-tool deliberation admission. ` +
        'They can be saved as candidates, but cannot hold deliberation roles.'
      );
    }
    const current = config.roles;
    const pick = (currentId: string, fallbackIdx: number) =>
      ids.includes(currentId) ? currentId : ids[Math.min(fallbackIdx, ids.length - 1)];
    roles = {
      deliberators: ids,
      decider: pick(current.decider, 0),
      summarizer: pick(current.summarizer, 0),
      verifier: pick(current.verifier, Math.min(1, ids.length - 1)),
    };
  }
  return { saved, roles, warnings };
}

async function interactiveSelect(discoveries: SourceDiscovery[]): Promise<{ selections: Selection[]; activate: boolean }> {
  const flat: { disc: SourceDiscovery; model: DiscoveredModel }[] = [];
  for (const d of discoveries) for (const m of d.models) flat.push({ disc: d, model: m });
  if (flat.length === 0) return { selections: [], activate: false };
  console.log('\nSelect participants to save (comma-separated numbers, empty to cancel):');
  flat.forEach((f, i) => {
    console.log(`  ${i + 1}. ${f.disc.source}/${f.model.model}${f.disc.admitted ? '' : ' (candidate only — cannot be activated)'}`);
  });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('> ');
    const idxs = answer.split(',').map((s) => Number(s.trim()) - 1).filter((n) => Number.isInteger(n) && n >= 0 && n < flat.length);
    const selections: Selection[] = [];
    for (const i of idxs) {
      const f = flat[i];
      let effort: string | undefined;
      const options = f.model.catalog?.reasoningEffortOptions ?? [];
      if (options.length > 0) {
        const a = await rl.question(`reasoning_effort for ${f.disc.source}/${f.model.model} (${options.join('/')}, empty = unset): `);
        if (a.trim()) {
          if (!options.includes(a.trim())) {
            console.log(`  ! "${a.trim()}" is not a native option; leaving unset`);
          } else {
            effort = a.trim();
          }
        }
      }
      selections.push({ source: f.disc.source, model: f.model.model, effort });
    }
    let activate = false;
    if (selections.length > 0) {
      const a = await rl.question('Activate this set into deliberation roles? (y/N): ');
      activate = a.trim().toLowerCase() === 'y';
    }
    return { selections, activate };
  } finally {
    rl.close();
  }
}

exec
/bin/bash -lc 'cat src/config/edit.ts; git show HEAD -- src/config/types.ts src/config/loader.ts src/cli.ts; cat src/models/models.test.ts' in /home/hatch/workspace/witan
 succeeded in 126ms:
/**
 * Source-level config editing for `witan models`.
 *
 * Safety rules (spec, astra R1 P1-4):
 * - Edit the raw YAML document, NEVER the loadConfig() output: that output
 *   has ${ENV_VAR} references expanded, and serializing it would persist
 *   plaintext secrets to disk.
 * - Untouched parts of the document (other participants, comments,
 *   unrelated sections) keep their original representation.
 * - The edited document must pass full validation before anything is
 *   written; writes go through a temp file + atomic rename, so a failure
 *   or cancellation leaves the original file byte-identical.
 */
import { readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs';
import { parse, parseDocument, type Document } from 'yaml';
import { DEFAULT_CONFIG, type ParticipantConfig, type RolesConfig, type WitanConfig } from './types.js';
import { expandEnv, validateConfig, defaultConfigPath } from './loader.js';

export interface RawConfigFile {
  path: string;
  text: string;
  /** Raw parsed YAML (env references NOT expanded). */
  raw: Record<string, unknown>;
}

export function readRawConfig(explicitPath?: string): RawConfigFile {
  const path = explicitPath ?? defaultConfigPath();
  if (!existsSync(path)) throw new Error(`Config file not found: ${path}`);
  const text = readFileSync(path, 'utf-8');
  const raw = parse(text) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Config document must be a non-empty mapping');
  }
  return { path, text, raw: raw as Record<string, unknown> };
}

/** Raw (unexpanded) participant entry of a source, for connection inheritance. */
export function rawParticipant(raw: Record<string, unknown>, id: string): ParticipantConfig | undefined {
  const participants = raw.participants as Record<string, unknown> | undefined;
  const entry = participants?.[id];
  if (!entry || typeof entry !== 'object') return undefined;
  return entry as ParticipantConfig;
}

/**
 * Connection fields a new participant inherits from its source.
 * Credentials are copied as the raw reference (e.g. "${GOOGLE_API_KEY}"),
 * never the expanded value. system_prompt is participant-specific and is
 * deliberately NOT inherited.
 */
export function inheritConnection(source: ParticipantConfig): ParticipantConfig {
  const out: ParticipantConfig = { transport: source.transport };
  if (source.base_url !== undefined) out.base_url = source.base_url;
  if (source.api_key !== undefined) out.api_key = source.api_key;
  if (source.quota !== undefined) out.quota = source.quota;
  if (source.quota_group !== undefined) out.quota_group = source.quota_group;
  if (source.free_tier !== undefined) out.free_tier = source.free_tier;
  return out;
}

/** Apply edits to a parsed document; returns the new document text. */
export function editConfigText(
  text: string,
  edits: { upsertParticipants?: Record<string, ParticipantConfig>; roles?: RolesConfig }
): string {
  const doc: Document = parseDocument(text);
  if (doc.errors.length > 0) throw new Error(`Config YAML parse error: ${doc.errors[0].message}`);
  if (edits.upsertParticipants) {
    for (const [id, entry] of Object.entries(edits.upsertParticipants)) {
      doc.setIn(['participants', id], entry);
    }
  }
  if (edits.roles) {
    doc.setIn(['roles'], edits.roles);
  }
  return doc.toString();
}

/** Parse edited text the way loadConfig would and run full validation. */
export function validateEditedText(text: string): void {
  const raw = parse(text) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Edited config is not a mapping');
  }
  const expanded = expandEnv(structuredClone(raw)) as WitanConfig;
  // loadConfig merges DEFAULT_CONFIG for absent top-level sections; mirror
  // that here so validation judges the same effective config.
  const merged = { ...structuredClone(DEFAULT_CONFIG), ...expanded } as WitanConfig;
  validateConfig(merged);
}

/** Validate-then-atomically-write. On any failure the original is untouched. */
export function writeConfigAtomic(path: string, newText: string): void {
  validateEditedText(newText);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, newText, 'utf-8');
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}
commit 3d1603393396b630b29305891348b8e9e196e225
Author: xiao-do <xiao-do@local>
Date:   Wed Oct 21 19:49:50 2026 +0800

    feat: witan models — discovery, candidate save, role activation (spec docs/guides/witan-models.md)

diff --git a/src/cli.ts b/src/cli.ts
index 606ce88..a5cd833 100644
--- a/src/cli.ts
+++ b/src/cli.ts
@@ -120,6 +120,18 @@ program
     });
   });
 
+program
+  .command('models')
+  .description('Discover models per configured source, save participants, activate roles')
+  .option('-c, --config <path>', 'config file path')
+  .option('--json', 'machine-readable output')
+  .option('--models <list>', 'save selections: <source>/<model>[@<effort>], comma-separated')
+  .option('--activate', 'assign the saved set to deliberation roles')
+  .action(async (opts) => {
+    const { runModelsCommand } = await import('./models/command.js');
+    await runModelsCommand(opts);
+  });
+
 program
   .command('mcp')
   .description('Start the MCP server over stdio (deliberate / deliberation_status tools)')
diff --git a/src/config/loader.ts b/src/config/loader.ts
index bc4bb46..e9ccb8d 100644
--- a/src/config/loader.ts
+++ b/src/config/loader.ts
@@ -96,11 +96,17 @@ export function validateConfig(config: WitanConfig): void {
     if (!['codex-cli', 'claude-code', 'gemini-api', 'openai-compatible', 'mock'].includes(p.transport)) {
       throw new Error(`Participant "${id}": unsupported transport "${p.transport}"`);
     }
-    for (const field of ['model', 'base_url', 'api_key', 'system_prompt', 'quota_group'] as const) {
+    for (const field of ['model', 'base_url', 'api_key', 'system_prompt', 'quota_group', 'reasoning_effort'] as const) {
       if (p[field] !== undefined && typeof p[field] !== 'string') {
         throw new Error(`Participant "${id}": ${field} must be a string`);
       }
     }
+    if (p.reasoning_effort !== undefined && !p.reasoning_effort.trim()) {
+      throw new Error(`Participant "${id}": reasoning_effort must be non-empty when present`);
+    }
+    if (p.free_tier !== undefined && typeof p.free_tier !== 'boolean') {
+      throw new Error(`Participant "${id}": free_tier must be a boolean`);
+    }
     if (p.quota_group !== undefined && !p.quota_group.trim()) throw new Error(`Participant "${id}": quota_group must be non-empty`);
   }
 }
diff --git a/src/config/types.ts b/src/config/types.ts
index 398a4fc..9121b95 100644
--- a/src/config/types.ts
+++ b/src/config/types.ts
@@ -21,6 +21,17 @@ export interface ParticipantConfig {
   quota?: { rpm?: number; rpd?: number };
   /** Shared account quota ledger key. Give aliases of one account the same group. */
   quota_group?: string;
+  /** User-declared: this source is a free-tier account (drives discovery labels). */
+  free_tier?: boolean;
+  /**
+   * Native reasoning-effort value for this participant's model (e.g. "xhigh").
+   * Stored as the model's own native value, passed through unchanged by the
+   * transport. Validated against the capabilities catalog at resolution
+   * time (invalid values warn + fall back, never hard-fail loading).
+   * NOTE: runtime request encoding is tracked separately in the roadmap;
+   * until it lands, this field is a stored preset.
+   */
+  reasoning_effort?: string;
   /** System prompt for this participant (anti-sycophancy etc.). */
   system_prompt?: string;
 }
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookupCatalog, resolveReasoningEffort, catalogModelsForTransport } from './catalog.js';
import { discoverAll, type TransportListers } from './discovery.js';
import { parseSelections, participantIdFor } from './command.js';
import { editConfigText, writeConfigAtomic, inheritConnection, readRawConfig } from '../config/edit.js';
import { loadConfig, validateConfig } from '../config/loader.js';
import type { WitanConfig } from '../config/types.js';

describe('catalog', () => {
  it('distinguishes unknown from unsupported', () => {
    expect(lookupCatalog('openai-compatible', 'no-such-model')).toBeUndefined();
    expect(lookupCatalog('mock', 'mock')?.reasoningEffortOptions).toEqual([]);
  });
  it('lists catalog models per transport', () => {
    expect(catalogModelsForTransport('codex-cli')).toContain('gpt-6.1-sol');
    expect(catalogModelsForTransport('gemini-api')).toContain('gemini-3.8-flash');
  });
});

describe('resolveReasoningEffort', () => {
  it('passes a valid native value through unchanged', () => {
    const r = resolveReasoningEffort('codex-cli', 'gpt-6.1-sol', 'xhigh');
    expect(r.state).toBe('ok');
    if (r.state === 'ok') expect(r.effective).toBe('xhigh');
  });
  it('rejects a non-native value with fallback to provider default', () => {
    const r = resolveReasoningEffort('gemini-api', 'gemini-3.8-flash', 'xhigh');
    expect(r.state).toBe('invalid');
  });
  it('rejects any value for a verified-unsupported model', () => {
    expect(resolveReasoningEffort('mock', 'mock', 'high').state).toBe('invalid');
  });
  it('keeps but flags values for unknown models', () => {
    const r = resolveReasoningEffort('openai-compatible', 'some-new-model', 'high');
    expect(r.state).toBe('unverified');
  });
  it('treats missing value as unset', () => {
    expect(resolveReasoningEffort('mock', 'mock', undefined).state).toBe('unset');
  });
});

const stubListers = (overrides: Partial<TransportListers> = {}): TransportListers => ({
  openaiCompatible: async () => ({ status: 'ok', models: ['gpt-6.1-sol', 'other-model'] }),
  gemini: async () => ({ status: 'no_auth', detail: 'models list rejected (HTTP 403)' }),
  cliStatus: async () => ({ available: true, detail: 'binary ok' }),
  ...overrides,
});

const twoSourceConfig = (): WitanConfig => ({
  version: 1,
  participants: {
    relay: { transport: 'openai-compatible', api_key: 'sk-test', base_url: 'https://example.invalid/v1' },
    gem: { transport: 'gemini-api', api_key: 'k', model: 'gemini-3.8-flash', free_tier: true, quota_group: 'gem-free' },
  },
  roles: { deliberators: ['relay'], decider: 'relay', summarizer: 'relay', verifier: 'relay' },
});

describe('discovery', () => {
  it('isolates per-source failures and annotates from the catalog', async () => {
    const results = await discoverAll(twoSourceConfig(), stubListers());
    const relay = results.find((r) => r.source === 'relay')!;
    const gem = results.find((r) => r.source === 'gem')!;
    expect(relay.status).toBe('ok');
    expect(relay.models.map((m) => m.model)).toEqual(['gpt-6.1-sol', 'other-model']);
    expect(relay.models[0].catalog?.reasoningEffortOptions).toContain('xhigh');
    expect(relay.models[1].catalog).toBeUndefined(); // unknown, not unsupported
    expect(gem.status).toBe('no_auth');
    expect(gem.models).toEqual([]);
    expect(gem.freeTier).toBe('yes');
  });

  it('falls back to catalog models, marked unverified, when enumeration is unavailable', async () => {
    const listers = stubListers({
      openaiCompatible: async () => ({ status: 'enumeration_unavailable', detail: 'HTTP 404' }),
    });
    const results = await discoverAll(twoSourceConfig(), listers);
    const relay = results.find((r) => r.source === 'relay')!;
    expect(relay.status).toBe('enumeration_unavailable');
    expect(relay.models.length).toBeGreaterThan(0);
    expect(relay.models.every((m) => !m.verified)).toBe(true);
  });

  it('marks CLI transports as not admitted and mock as admitted', async () => {
    const cfg: WitanConfig = {
      version: 1,
      participants: {
        gpt: { transport: 'codex-cli' },
        m: { transport: 'mock' },
      },
      roles: { deliberators: ['m'], decider: 'm', summarizer: 'm', verifier: 'm' },
    };
    const results = await discoverAll(cfg, stubListers());
    expect(results.find((r) => r.source === 'gpt')!.admitted).toBe(false);
    expect(results.find((r) => r.source === 'gpt')!.models.length).toBeGreaterThan(0);
    expect(results.find((r) => r.source === 'm')!.admitted).toBe(true);
  });
});

describe('selections and participant ids', () => {
  it('parses source/model@effort', () => {
    expect(parseSelections('relay/gpt-6.1-sol@xhigh, gem/gemini-3.8-flash')).toEqual([
      { source: 'relay', model: 'gpt-6.1-sol', effort: 'xhigh' },
      { source: 'gem', model: 'gemini-3.8-flash', effort: undefined },
    ]);
  });
  it('rejects malformed selections', () => {
    expect(() => parseSelections('noslash')).toThrow();
  });
  it('reuses the source id for its own model and suffixes others', () => {
    const raw = { participants: { relay: { transport: 'openai-compatible', model: 'gpt-6.1-sol' } } };
    expect(participantIdFor(raw, { source: 'relay', model: 'gpt-6.1-sol' })).toBe('relay');
    expect(participantIdFor(raw, { source: 'relay', model: 'other-model' })).toBe('relay-other-model');
  });
});

describe('inheritConnection', () => {
  it('copies connection + quota but not system_prompt, and keeps the raw key reference', () => {
    const entry = inheritConnection({
      transport: 'gemini-api',
      api_key: '${GOOGLE_API_KEY}',
      quota: { rpm: 5 },
      quota_group: 'gem-free',
      free_tier: true,
      system_prompt: 'be nice',
    });
    expect(entry.api_key).toBe('${GOOGLE_API_KEY}');
    expect(entry.quota_group).toBe('gem-free');
    expect(entry.system_prompt).toBeUndefined();
  });
});

const SAMPLE = `# my witan config — hand-edited, keep my comments
version: 1
participants:
  relay:
    transport: openai-compatible
    base_url: https://example.invalid/v1
    api_key: \${MY_KEY}
    model: gpt-6.1-sol
  m1: { transport: mock }
roles:
  deliberators: [m1]
  decider: m1
  summarizer: m1
  verifier: m1
deliberation: { max_rounds: 2 }
`;

describe('source-level config editing', () => {
  it('upserts a participant without expanding env refs or dropping comments', () => {
    const out = editConfigText(SAMPLE, {
      upsertParticipants: {
        'relay-other-model': { transport: 'openai-compatible', base_url: 'https://example.invalid/v1', api_key: '${MY_KEY}', model: 'other-model' },
      },
    });
    expect(out).toContain('${MY_KEY}');
    expect(out).not.toContain('sk-'); // no expanded secret materialized
    expect(out).toContain('# my witan config');
    expect(out).toContain('max_rounds: 2');
    const loaded = (() => {
      const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
      const p = join(dir, 'config.yaml');
      writeFileSync(p, out);
      return loadConfig(p);
    })();
    expect(loaded.participants['relay-other-model'].model).toBe('other-model');
    expect(loaded.participants.relay.api_key).toBe(process.env.MY_KEY ?? '');
  });

  it('replaces roles atomically and validates the result', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, SAMPLE);
    const out = editConfigText(SAMPLE, {
      roles: { deliberators: ['relay', 'm1'], decider: 'relay', summarizer: 'm1', verifier: 'm1' },
    });
    writeConfigAtomic(p, out);
    const loaded = loadConfig(p);
    expect(loaded.roles.deliberators).toEqual(['relay', 'm1']);
    expect(() => validateConfig(loaded)).not.toThrow();
  });

  it('refuses to write an invalid edit and leaves the file byte-identical', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, SAMPLE);
    const bad = editConfigText(SAMPLE, {
      roles: { deliberators: ['ghost'], decider: 'ghost', summarizer: 'ghost', verifier: 'ghost' },
    });
    expect(() => writeConfigAtomic(p, bad)).toThrow();
    expect(readFileSync(p, 'utf-8')).toBe(SAMPLE);
    expect(existsSync(`${p}.tmp-${process.pid}`)).toBe(false);
  });

  it('readRawConfig returns unexpanded participants', () => {
    const dir = mkdtempSync(join(tmpdir(), 'witan-edit-'));
    const p = join(dir, 'config.yaml');
    writeFileSync(p, SAMPLE);
    const rawFile = readRawConfig(p);
    const relay = (rawFile.raw.participants as Record<string, { api_key?: string }>).relay;
    expect(relay.api_key).toBe('${MY_KEY}');
  });
});

codex
The loader never calls the reasoning-effort resolver, so invalid configured values pass through without warning. The save path also has collision cases that can overwrite participants. I’m checking how those interact with role admission and which acceptance criteria the tests actually cover. I also read the required cloud-runtime skill; its status tool isn’t available here.
exec
/bin/bash -lc "cat src/config/loader.ts; cat src/providers/factory.ts; cat package.json; rg -n 'toolPolicy|reasoning_effort|quota_group|scripted|runModelsCommand' src; nl -ba src/models/command.ts; nl -ba src/config/edit.ts" in /home/hatch/workspace/witan
 succeeded in 25ms:
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { DEFAULT_CONFIG, type WitanConfig } from './types.js';
import { validateConsensusV2Config } from '../consensus/types.js';

export function defaultConfigPath(): string {
  return join(homedir(), '.witan', 'config.yaml');
}

/** Expand ${VAR} from environment. Empty string when unset. Exported for testing. */
export function expandEnv(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] || '');
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)]));
  }
  return value;
}

export function loadConfig(explicitPath?: string): WitanConfig {
  const path = explicitPath ?? defaultConfigPath();
  // An explicitly given path must exist (R14). Only the default path may
  // fall back to built-in defaults.
  if (explicitPath && !existsSync(path)) {
    throw new Error(`Config file not found: ${path}`);
  }
  let raw: unknown = {};
  if (existsSync(path)) {
    raw = parse(readFileSync(path, 'utf-8'));
    if (!isObject(raw) || Object.keys(raw).length === 0) throw new Error('Config document must be a non-empty mapping');
  }
  // Always expand env, including the built-in default (R13).
  const expanded = expandEnv({ ...structuredClone(DEFAULT_CONFIG), ...(raw as object) }) as WitanConfig;
  return expanded;
}

/**
 * Validate role assignments and protocol preconditions BEFORE any model
 * call (R15). Throws on error.
 */
export function validateConfig(config: WitanConfig): void {
  if (!isObject(config)) throw new Error('Config is empty or invalid');
  if (config.version !== 1) throw new Error('Config version must be 1');
  if (!isObject(config.participants)) throw new Error('participants must be an object');
  const participants = config.participants;
  const ids = Object.keys(participants);
  if (ids.length === 0) throw new Error('No participants configured');

  const roles = config.roles;
  if (!isObject(roles)) throw new Error('Missing or invalid roles section');
  const check = (role: string, id: string) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error(`Role "${role}" must reference a non-empty participant ID`);
    if (!ids.includes(id)) throw new Error(`Role "${role}" references unknown participant "${id}"`);
  };
  if (!Array.isArray(roles.deliberators) || roles.deliberators.length === 0) {
    throw new Error('At least one deliberator is required');
  }
  // Duplicate deliberator IDs would corrupt per-participant state (R15).
  const dupes = roles.deliberators.filter((d, i) => roles.deliberators.indexOf(d) !== i);
  if (dupes.length > 0) throw new Error(`Duplicate deliberator IDs: ${[...new Set(dupes)].join(', ')}`);
  for (const d of roles.deliberators) check('deliberators', d);
  check('decider', roles.decider);
  check('summarizer', roles.summarizer);
  check('verifier', roles.verifier);

  // Rounds: bounded positive integer.
  if (config.deliberation !== undefined && !isObject(config.deliberation)) {
    throw new Error('deliberation must be an object');
  }
  const maxRounds = config.deliberation?.max_rounds === undefined ? 3 : config.deliberation.max_rounds;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 10) {
    throw new Error(`deliberation.max_rounds must be an integer 1..10, got ${maxRounds}`);
  }

  // Consensus v2 section: range-checked when present (defaults fill the rest).
  if (config.consensus_v2 !== undefined) {
    validateConsensusV2Config(config.consensus_v2);
  }

  // Quota hints must be sane numbers when present.
  for (const [id, p] of Object.entries(participants)) {
    if (!id.trim() || !isObject(p)) throw new Error(`Participant "${id}": must be an object with a non-empty ID`);
    if (p.quota !== undefined) {
      if (!isObject(p.quota)) throw new Error(`Participant "${id}": quota must be an object`);
      for (const k of ['rpm', 'rpd'] as const) {
        const v = p.quota[k];
        if (v !== undefined && (!Number.isFinite(v) || (v as number) <= 0)) {
          throw new Error(`Participant "${id}": quota.${k} must be a positive number, got ${v}`);
        }
      }
    }
    if (!['codex-cli', 'claude-code', 'gemini-api', 'openai-compatible', 'mock'].includes(p.transport)) {
      throw new Error(`Participant "${id}": unsupported transport "${p.transport}"`);
    }
    for (const field of ['model', 'base_url', 'api_key', 'system_prompt', 'quota_group', 'reasoning_effort'] as const) {
      if (p[field] !== undefined && typeof p[field] !== 'string') {
        throw new Error(`Participant "${id}": ${field} must be a string`);
      }
    }
    if (p.reasoning_effort !== undefined && !p.reasoning_effort.trim()) {
      throw new Error(`Participant "${id}": reasoning_effort must be non-empty when present`);
    }
    if (p.free_tier !== undefined && typeof p.free_tier !== 'boolean') {
      throw new Error(`Participant "${id}": free_tier must be a boolean`);
    }
    if (p.quota_group !== undefined && !p.quota_group.trim()) throw new Error(`Participant "${id}": quota_group must be non-empty`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/**
 * Provider factory + availability resolution.
 *
 * Graceful degradation: unavailable participants are reported, not fatal —
 * the deliberation core decides whether it can proceed with the remainder.
 */
import type { ParticipantConfig } from '../config/types.js';
import type { AIProvider, ProviderStatus } from './types.js';
import { CodexCliProvider } from './cli/codex.js';
import { ClaudeCodeProvider } from './cli/claude-code.js';
import { GeminiApiProvider } from './api/gemini.js';
import { OpenAICompatibleProvider } from './api/openai-compatible.js';
import { MockProvider } from './mock.js';
import { currentSignal, throwIfAborted } from '../utils/cancellation.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const providerScopes = new AsyncLocalStorage<Set<AIProvider>>();

/** Own resources even when a caller (including frozen v2) returns early. */
export async function withProviderScope<T>(fn: () => Promise<T>): Promise<T> {
  const providers = new Set<AIProvider>();
  return providerScopes.run(providers, async () => {
    try { return await fn(); } finally {
      const cleanup = await Promise.allSettled([...providers].map((provider) => provider.dispose?.()));
      const failed = cleanup.filter((entry) => entry.status === 'rejected');
      if (failed.length) throw new AggregateError(failed.map((entry) => entry.reason), 'Provider resource cleanup failed');
    }
  });
}

export function createProvider(id: string, cfg: ParticipantConfig): AIProvider {
  switch (cfg.transport) {
    case 'codex-cli':
      return new CodexCliProvider({ name: id, binary: 'codex', binEnvVar: 'CODEX_BIN', model: cfg.model });
    case 'claude-code':
      return new ClaudeCodeProvider({ name: id, binary: 'claude', model: cfg.model });
    case 'gemini-api':
      return new GeminiApiProvider({
        name: id,
        apiKey: cfg.api_key ?? '',
        model: cfg.model ?? 'gemini-3.8-flash',
        baseURL: cfg.base_url,
      });
    case 'openai-compatible':
      return new OpenAICompatibleProvider({
        name: id,
        apiKey: cfg.api_key ?? '',
        model: cfg.model ?? '',
        baseURL: cfg.base_url,
      });
    case 'mock':
      return new MockProvider(id);
    // Explicitly unsupported: fail loudly instead of silently misrouting (R19).
    case 'anthropic-api':
      throw new Error(
        `Participant "${id}": transport "anthropic-api" is not implemented. ` +
        `Use transport "openai-compatible" with an Anthropic-compatible endpoint, or wait for native support.`
      );
    case 'gemini-cli':
      throw new Error(
        `Participant "${id}": transport "gemini-cli" is not supported (no programmatic free-tier path). ` +
        `Use "gemini-api" with an AI Studio key instead.`
      );
    default:
      throw new Error(`Unknown transport "${cfg.transport}" for participant "${id}"`);
  }
}

export interface ResolvedParticipant {
  id: string;
  provider: AIProvider;
  status: ProviderStatus;
}

/** Build providers for the given ids and check each one's availability. */
export async function resolveParticipants(
  ids: string[],
  participants: Record<string, ParticipantConfig>,
  create: (id: string, cfg: ParticipantConfig) => AIProvider = createProvider,
  options: { signal?: AbortSignal; requireZeroTools?: boolean; onProvider?: (provider: AIProvider) => void } = {}
): Promise<ResolvedParticipant[]> {
  const signal = currentSignal(options.signal);
  const results: ResolvedParticipant[] = [];
  for (const id of ids) {
    throwIfAborted(signal);
    const cfg = participants[id];
    if (!cfg) throw new Error(`Unknown participant "${id}"`);
    const provider = create(id, cfg);
    providerScopes.getStore()?.add(provider);
    options.onProvider?.(provider);
    let status: ProviderStatus;
    try {
      if (options.requireZeroTools && provider.toolPolicy !== 'disabled') {
        status = {
          available: false,
          reason: 'tool_policy',
          detail: `${provider.transport}: deliberation requires verified zero tools and session isolation; toolPolicy=${provider.toolPolicy ?? 'unknown'}. Use a tool-free API transport.`,
        };
      } else {
        status = await provider.checkAvailability({ signal });
      }
    } catch (err) {
      throwIfAborted(signal);
      status = { available: false, reason: 'error', detail: (err as Error).message?.slice(0, 200) };
    }
    results.push({ id, provider, status });
  }
  return results;
}
{"bin":{"witan":"./dist/cli.js"},"dependencies":{"@anthropic-ai/sdk":"^0.71.2","@google/generative-ai":"^0.24.1","commander":"^14.0.2","openai":"^6.16.0","yaml":"^2.8.2"},"description":"Many models deliberate, one executes. Model-agnostic multi-model deliberation engine.","devDependencies":{"@types/node":"^25.0.10","tsx":"^4.21.0","typescript":"^5.9.3","vitest":"^4.0.18"},"license":"MIT","name":"witan","scripts":{"build":"tsc","dev":"tsx src/cli.ts","test":"vitest run"},"type":"module","version":"0.3.2"}src/models/models.test.ts:56:    gem: { transport: 'gemini-api', api_key: 'k', model: 'gemini-3.8-flash', free_tier: true, quota_group: 'gem-free' },
src/models/models.test.ts:125:      quota_group: 'gem-free',
src/models/models.test.ts:130:    expect(entry.quota_group).toBe('gem-free');
src/test-fixtures/cli-r2.py:51:    if mode == 'scripted':
src/models/command.ts:56:export async function runModelsCommand(opts: ModelsCommandOptions): Promise<void> {
src/models/command.ts:139:      reasoning_effort_options: m.catalog ? m.catalog.reasoningEffortOptions : null,
src/models/command.ts:190:    if (sel.effort !== undefined) entry.reasoning_effort = sel.effort;
src/models/command.ts:191:    const resolution = resolveReasoningEffort(entry.transport, entry.model, entry.reasoning_effort);
src/models/command.ts:194:      if (resolution.state === 'invalid') delete entry.reasoning_effort;
src/models/command.ts:243:        const a = await rl.question(`reasoning_effort for ${f.disc.source}/${f.model.model} (${options.join('/')}, empty = unset): `);
src/models/discovery.ts:126:    quotaGroup: p.quota_group,
src/models/discovery.ts:131:/** Zero-tool admission for a transport, via its provider's declared toolPolicy. */
src/models/discovery.ts:139:    return provider.toolPolicy === 'disabled';
src/models/catalog.ts:13: * reasoning_effort values are the model's NATIVE option values (e.g.
src/models/catalog.ts:82: * Resolve a participant's configured reasoning_effort against the catalog.
src/models/catalog.ts:94:      warning: `reasoning_effort "${requested}" cannot be verified for ${transport}/${model ?? '(default model)'} (not in catalog); kept as configured`,
src/models/catalog.ts:101:      warning: `reasoning_effort "${requested}" set but ${transport}/${model} does not support reasoning effort; the parameter will be omitted (provider default applies)`,
src/models/catalog.ts:108:      warning: `reasoning_effort "${requested}" is not a native option for ${transport}/${model} (options: ${entry.reasoningEffortOptions.join(', ')}); the parameter will be omitted (provider default applies)`,
src/consensus.test.ts:267:function scripted(handlers: Record<string, (msgs: ChatMessage[]) => string>) {
src/consensus.test.ts:273:    throw new Error(`no scripted reply for prompt: ${text.slice(0, 160)}`);
src/consensus.test.ts:279:  return scripted({
src/consensus.test.ts:305:  scripted({
src/consensus.test.ts:319:  scripted({
src/consensus.test.ts:325:  scripted({
src/consensus.test.ts:329:/** 合并多个 scripted handler（同一 participant 在多阶段被调用）。 */
src/consensus.test.ts:339:    throw new Error('no scripted reply matched');
src/consensus.test.ts:371:          scripted({ '[witan-v2:phase-1-proposal]': () => phase1.alice }),
src/consensus.test.ts:380:          scripted({ '[witan-v2:phase-1-proposal]': () => phase1.bob }),
src/consensus.test.ts:389:          scripted({ '[witan-v2:phase-1-proposal]': () => phase1.carol }),
src/consensus.test.ts:415:          scripted({ '[witan-v2:phase-1-proposal]': () => proposalJson('SUMMARY-A', '缓存优先方案', '风险 A') }),
src/consensus.test.ts:424:          scripted({ '[witan-v2:phase-1-proposal]': () => proposalJson('SUMMARY-B', '队列削峰方案', '风险 B') }),
src/consensus.test.ts:433:          scripted({ '[witan-v2:phase-1-proposal]': () => proposalJson('SUMMARY-C', '限流降级方案', '风险 C') }),
src/consensus-fixes.test.ts:25:function scripted(handlers: Record<string, (msgs: ChatMessage[]) => string>) {
src/consensus-fixes.test.ts:31:    throw new Error(`no scripted reply for prompt: ${text.slice(0, 160)}`);
src/consensus-fixes.test.ts:44:    throw new Error('no scripted reply matched');
src/consensus-fixes.test.ts:70:  return scripted({
src/consensus-fixes.test.ts:106:  scripted({
src/consensus-fixes.test.ts:136:  scripted({
src/consensus-fixes.test.ts:146:  scripted({
src/consensus-fixes.test.ts:151:  scripted({
src/consensus-fixes.test.ts:159:  scripted({
src/consensus-fixes.test.ts:175:  return scripted({
src/consensus-fixes.test.ts:256:      scripted({ '[witan-v2:phase-1-proposal]': () => p1[id] }),
src/consensus-fixes.test.ts:292:      readonly toolPolicy = 'sandboxed' as const;
src/consensus-fixes.test.ts:313:      readonly toolPolicy = 'sandboxed' as const;
src/consensus-fixes.test.ts:335:          scripted({ '[witan-v2:phase-1-proposal]': () => p1.alice }),
src/consensus-fixes.test.ts:341:          scripted({ '[witan-v2:phase-1-proposal]': () => p1.bob }),
src/consensus-fixes.test.ts:347:          scripted({ '[witan-v2:phase-1-proposal]': () => p1.carol }),
src/consensus-fixes.test.ts:398:      scripted({
src/consensus-fixes.test.ts:436:        scripted({ '[witan-v2:phase-1-proposal]': () => stdProposals().bob }),
src/consensus-fixes.test.ts:469:      carol: [advocateReply(null), criticReply(), confirmReply('accept'), scripted({
src/consensus-fixes.test.ts:584:          scripted({ '[witan-v2:phase-1-proposal]': () => p1[id as keyof typeof p1] }),
src/consensus-fixes.test.ts:808:      scripted({
src/consensus-fixes.test.ts:894:          scripted({ '[witan-v2:phase-1-proposal]': () => p1[id as keyof typeof p1] }),
src/consensus-fixes.test.ts:910:        scripted({
src/consensus-fixes.test.ts:957:    const badHandling = scripted({
src/consensus-fixes.test.ts:980:    const badCritic = scripted({
src/consensus-fixes.test.ts:1013:          scripted({ '[witan-v2:phase-1-proposal]': () => p1[id as keyof typeof p1] }),
src/consensus-fixes.test.ts:1026:      replies: combine(scripted({
src/consensus-fixes.test.ts:1065:    const deciderSelect = scripted({
src/consensus-fixes.test.ts:1096:        scripted({ '[witan-v2:phase-1-proposal]': () => p1.carol }),
src/consensus-fixes.test.ts:1112:    const flakyCritic = scripted({
src/cli.ts:131:    const { runModelsCommand } = await import('./models/command.js');
src/cli.ts:132:    await runModelsCommand(opts);
src/consensus/protocol.ts:8: * - zero-tool 准入（R-02/§2 P5）：只接受 toolPolicy='disabled' 的 provider。
src/consensus/protocol.ts:893:      const policy = r.provider.toolPolicy ?? 'unknown';
src/consensus/protocol.ts:894:      audit.record('toolfree_check', { participant: r.id, transport: r.provider.transport, toolPolicy: policy });
src/consensus/protocol.ts:895:      if (policy !== 'disabled') toolOffenders.push(`${r.id} (transport=${r.provider.transport}, toolPolicy=${policy})`);
src/witan.test.ts:35:function scripted(create: (id: string, cfg: ParticipantConfig) => MockProvider): DeliberationOptions {
src/witan.test.ts:48:    const result = await deliberate('MARKER-TOPIC', config, scripted((id) => {
src/witan.test.ts:96:    const result = await deliberate('topic', config, scripted((id) => {
src/witan.test.ts:118:    const result = await deliberate('topic', config, scripted((id) => {
src/witan.test.ts:135:    const result = await deliberate('topic', config, scripted((id) => {
src/witan.test.ts:156:    const result = await deliberate('topic', config, scripted((id) => {
src/witan.test.ts:176:    const result = await deliberate('topic', config, scripted((id) => {
src/witan.test.ts:196:    const result = await deliberate('topic', config, scripted((id) => {
src/witan.test.ts:220:    const result = await deliberate('topic', config, scripted((id) => {
src/mcp/mcp-r2.test.ts:145:it('R06 quota_group aliases share their account ledger across concurrent jobs', async () => {
src/mcp/mcp-r2.test.ts:149:    input.participants = { a: { transport: 'mock', quota: { rpd: 1 }, quota_group: 'account' },
src/mcp/mcp-r2.test.ts:150:      b: { transport: 'mock', quota: { rpd: 1 }, quota_group: 'account' } };
src/mcp/jobs.ts:225:        .filter(([, participant]) => participant.quota_group !== undefined)
src/mcp/jobs.ts:226:        .map(([id, participant]) => [id, participant.quota_group!]));
src/config/edit.ts:56:  if (source.quota_group !== undefined) out.quota_group = source.quota_group;
src/config/types.ts:23:  quota_group?: string;
src/config/types.ts:34:  reasoning_effort?: string;
src/config/loader.ts:99:    for (const field of ['model', 'base_url', 'api_key', 'system_prompt', 'quota_group', 'reasoning_effort'] as const) {
src/config/loader.ts:104:    if (p.reasoning_effort !== undefined && !p.reasoning_effort.trim()) {
src/config/loader.ts:105:      throw new Error(`Participant "${id}": reasoning_effort must be non-empty when present`);
src/config/loader.ts:110:    if (p.quota_group !== undefined && !p.quota_group.trim()) throw new Error(`Participant "${id}": quota_group must be non-empty`);
src/config/config-r2.test.ts:19:    { participants: { a: { transport: 'mock', quota_group: [] } } }, { participants: { a: { transport: 'mock', api_key: 1 } } },
src/providers/types.ts:36:  readonly toolPolicy?: 'disabled' | 'sandboxed' | 'unknown';
src/providers/factory.ts:93:      if (options.requireZeroTools && provider.toolPolicy !== 'disabled') {
src/providers/factory.ts:97:          detail: `${provider.transport}: deliberation requires verified zero tools and session isolation; toolPolicy=${provider.toolPolicy ?? 'unknown'}. Use a tool-free API transport.`,
src/providers/mock.ts:16:  readonly toolPolicy = 'disabled' as const;
src/providers/api/openai-compatible.ts:21:  readonly toolPolicy = 'disabled' as const;
src/providers/api/gemini.ts:21:  readonly toolPolicy = 'disabled' as const;
src/providers/cli/codex.ts:12:  readonly toolPolicy = 'sandboxed' as const;
src/providers/cli/cli-r2.test.ts:174:    vi.stubEnv('WITAN_CLI_TEST_MODE', 'scripted');
src/providers/cli/cli-r2.test.ts:179:      Object.defineProperty(provider, 'toolPolicy', { value: 'disabled' }); return provider;
src/providers/cli/claude-code.ts:4: * Official tool/context controls, with conservative toolPolicy: managed policy
src/providers/cli/base.ts:112:  readonly toolPolicy: 'sandboxed' | 'unknown' = 'unknown';
src/deliberation/protocol.ts:112:  const quotaOf = (id: string) => ({ ...config.participants[id]?.quota, group: config.participants[id]?.quota_group });
     1	/**
     2	 * `witan models` command: discovery listing, candidate saving, activation.
     3	 *
     4	 * Modes:
     5	 * - default: read-only listing (table, or --json for machines)
     6	 * - --models a/b,c/d[@effort]: save selected candidates as participants
     7	 * - --activate: additionally assign the saved set to roles
     8	 * - interactive (TTY, no --models): numbered multi-select prompts
     9	 *
    10	 * Saving edits the raw YAML source (env references stay unexpanded);
    11	 * activation is refused for transports that fail zero-tool admission.
    12	 */
    13	import { createInterface } from 'node:readline/promises';
    14	import type { WitanConfig, ParticipantConfig, RolesConfig } from '../config/types.js';
    15	import { loadConfig } from '../config/loader.js';
    16	import { readRawConfig, rawParticipant, inheritConnection, editConfigText, writeConfigAtomic, type RawConfigFile } from '../config/edit.js';
    17	import { discoverAll, type SourceDiscovery, type DiscoveredModel } from './discovery.js';
    18	import { resolveReasoningEffort } from './catalog.js';
    19	
    20	export interface ModelsCommandOptions {
    21	  config?: string;
    22	  json?: boolean;
    23	  models?: string;
    24	  activate?: boolean;
    25	}
    26	
    27	interface Selection {
    28	  source: string;
    29	  model: string;
    30	  effort?: string;
    31	}
    32	
    33	const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_-]+/g, '-');
    34	
    35	/** Participant id for a selection: reuse the source id for its own model. */
    36	export function participantIdFor(raw: Record<string, unknown>, sel: Selection): string {
    37	  const sourceEntry = rawParticipant(raw, sel.source);
    38	  if (sourceEntry && (sourceEntry.model === sel.model || sourceEntry.model === undefined)) {
    39	    return sel.source;
    40	  }
    41	  return `${sel.source}-${sanitize(sel.model)}`;
    42	}
    43	
    44	export function parseSelections(spec: string): Selection[] {
    45	  return spec.split(',').map((part) => {
    46	    const trimmed = part.trim();
    47	    const [head, effort] = trimmed.split('@');
    48	    const slash = head.indexOf('/');
    49	    if (slash <= 0 || slash === head.length - 1) {
    50	      throw new Error(`Invalid selection "${trimmed}": expected <source>/<model>[@<effort>]`);
    51	    }
    52	    return { source: head.slice(0, slash), model: head.slice(slash + 1), effort: effort || undefined };
    53	  }).filter((s) => s.model.length > 0);
    54	}
    55	
    56	export async function runModelsCommand(opts: ModelsCommandOptions): Promise<void> {
    57	  const config: WitanConfig = loadConfig(opts.config);
    58	  let rawFile: RawConfigFile | null = null;
    59	  try {
    60	    rawFile = readRawConfig(opts.config);
    61	  } catch {
    62	    rawFile = null; // listing still works from defaults; saving will refuse
    63	  }
    64	  const discoveries = await discoverAll(config);
    65	
    66	  let selections: Selection[] = [];
    67	  if (opts.models) {
    68	    selections = parseSelections(opts.models);
    69	  }
    70	
    71	  let interactive = false;
    72	  let activate = opts.activate === true;
    73	  if (!opts.models && !opts.json && process.stdin.isTTY) {
    74	    interactive = true;
    75	    const picked = await interactiveSelect(discoveries);
    76	    selections = picked.selections;
    77	    activate = picked.activate;
    78	  }
    79	
    80	  let saved: Record<string, ParticipantConfig> | undefined;
    81	  let roles: RolesConfig | undefined;
    82	  const warnings: string[] = [];
    83	
    84	  if (selections.length > 0) {
    85	    if (!rawFile) {
    86	      throw new Error('No config file to write to. Run `witan init` first, then configure your providers.');
    87	    }
    88	    const result = buildSave(rawFile, discoveries, selections, activate, config);
    89	    saved = result.saved;
    90	    roles = result.roles;
    91	    warnings.push(...result.warnings);
    92	    const newText = editConfigText(rawFile.text, { upsertParticipants: saved, roles });
    93	    writeConfigAtomic(rawFile.path, newText);
    94	  }
    95	
    96	  if (opts.json) {
    97	    console.log(JSON.stringify({
    98	      sources: discoveries.map(toJsonSource),
    99	      ...(saved ? { saved: Object.keys(saved) } : {}),
   100	      ...(roles ? { roles } : {}),
   101	      ...(warnings.length ? { warnings } : {}),
   102	    }, null, 2));
   103	  } else {
   104	    if (!saved) printTable(discoveries);
   105	    if (!opts.models && !interactive && !process.stdin.isTTY) {
   106	      console.log('\n(non-interactive terminal: listing only. Use --models <source>/<model>,... to save, --activate to assign roles.)');
   107	    }
   108	    for (const w of warnings) console.log(`  ! ${w}`);
   109	    if (saved) {
   110	      console.log(`\nSaved participants: ${Object.keys(saved).join(', ')}`);
   111	      if (roles) {
   112	        console.log(`Roles: deliberators=[${roles.deliberators.join(', ')}], decider=${roles.decider}, summarizer=${roles.summarizer}, verifier=${roles.verifier}`);
   113	      } else {
   114	        console.log('(saved as candidates only — not activated into roles)');
   115	      }
   116	    }
   117	    const freeSources = discoveries.filter((d) => d.freeTier === 'yes');
   118	    if (freeSources.length > 0) {
   119	      console.log('\nNote: free-tier sources are flagged in config. Free-tier inputs may be used by the provider to improve their products — do not deliberate unpublished material on them unknowingly.');
   120	    }
   121	  }
   122	
   123	  // Exit code: non-zero only when discovery found nothing usable at all.
   124	  const anyModels = discoveries.some((d) => d.models.length > 0);
   125	  if (!anyModels) process.exitCode = 1;
   126	}
   127	
   128	function toJsonSource(d: SourceDiscovery) {
   129	  return {
   130	    source: d.source,
   131	    transport: d.transport,
   132	    status: d.status,
   133	    detail: d.detail,
   134	    admitted_zero_tool: d.admitted,
   135	    free_tier: d.freeTier,
   136	    models: d.models.map((m: DiscoveredModel) => ({
   137	      model: m.model,
   138	      verified: m.verified,
   139	      reasoning_effort_options: m.catalog ? m.catalog.reasoningEffortOptions : null,
   140	      note: m.catalog?.note,
   141	    })),
   142	  };
   143	}
   144	
   145	function printTable(discoveries: SourceDiscovery[]): void {
   146	  console.log('Model discovery (no generation calls made). Enumeration success does not');
   147	  console.log('guarantee generation availability.\n');
   148	  for (const d of discoveries) {
   149	    const status = d.status === 'ok' ? 'OK  ' : d.status.toUpperCase().slice(0, 4);
   150	    console.log(`${status} ${d.source} (${d.transport})${d.admitted ? '' : '  [not admitted for deliberation: zero-tool policy]'}${d.freeTier === 'yes' ? '  [free tier]' : ''}`);
   151	    if (d.detail) console.log(`      ${d.detail}`);
   152	    for (const m of d.models) {
   153	      const effort = m.catalog
   154	        ? (m.catalog.reasoningEffortOptions.length > 0
   155	          ? `effort: ${m.catalog.reasoningEffortOptions.join('/')}`
   156	          : 'effort: unsupported')
   157	        : 'effort: unknown';
   158	      console.log(`      - ${d.source}/${m.model}${m.verified ? '' : ' (catalog, unverified)'}  [${effort}]${m.catalog?.note ? `  ${m.catalog.note}` : ''}`);
   159	    }
   160	    if (d.models.length === 0) console.log('      (no models)');
   161	  }
   162	}
   163	
   164	function buildSave(
   165	  rawFile: RawConfigFile,
   166	  discoveries: SourceDiscovery[],
   167	  selections: Selection[],
   168	  activate: boolean,
   169	  config: WitanConfig
   170	): { saved: Record<string, ParticipantConfig>; roles?: RolesConfig; warnings: string[] } {
   171	  const warnings: string[] = [];
   172	  const saved: Record<string, ParticipantConfig> = {};
   173	  const bySource = new Map(discoveries.map((d) => [d.source, d]));
   174	
   175	  for (const sel of selections) {
   176	    const disc = bySource.get(sel.source);
   177	    if (!disc) throw new Error(`Unknown source "${sel.source}" (not a configured participant)`);
   178	    if (!disc.models.some((m) => m.model === sel.model)) {
   179	      throw new Error(`Model "${sel.model}" was not discovered for source "${sel.source}"`);
   180	    }
   181	    const sourceRaw = rawParticipant(rawFile.raw, sel.source);
   182	    if (!sourceRaw) throw new Error(`Source "${sel.source}" missing from raw config`);
   183	    const id = participantIdFor(rawFile.raw, sel);
   184	    const existing = rawParticipant(rawFile.raw, id);
   185	    if (existing && existing.transport === sourceRaw.transport && existing.model !== undefined && existing.model !== sel.model) {
   186	      throw new Error(`Participant id "${id}" already exists with model "${existing.model}"; rename it manually before saving "${sel.model}" under the same id`);
   187	    }
   188	    const entry = inheritConnection(sourceRaw);
   189	    entry.model = sel.model;
   190	    if (sel.effort !== undefined) entry.reasoning_effort = sel.effort;
   191	    const resolution = resolveReasoningEffort(entry.transport, entry.model, entry.reasoning_effort);
   192	    if (resolution.state === 'invalid' || resolution.state === 'unverified') {
   193	      warnings.push(`${id}: ${resolution.warning}`);
   194	      if (resolution.state === 'invalid') delete entry.reasoning_effort;
   195	    }
   196	    saved[id] = entry;
   197	  }
   198	
   199	  let roles: RolesConfig | undefined;
   200	  if (activate) {
   201	    const ids = Object.keys(saved);
   202	    const blocked = ids.filter((id) => {
   203	      const sel = selections.find((s) => participantIdFor(rawFile.raw, s) === id);
   204	      return sel ? bySource.get(sel.source)?.admitted !== true : true;
   205	    });
   206	    if (blocked.length > 0) {
   207	      throw new Error(
   208	        `Activation refused: ${blocked.join(', ')} — their transports do not meet zero-tool deliberation admission. ` +
   209	        'They can be saved as candidates, but cannot hold deliberation roles.'
   210	      );
   211	    }
   212	    const current = config.roles;
   213	    const pick = (currentId: string, fallbackIdx: number) =>
   214	      ids.includes(currentId) ? currentId : ids[Math.min(fallbackIdx, ids.length - 1)];
   215	    roles = {
   216	      deliberators: ids,
   217	      decider: pick(current.decider, 0),
   218	      summarizer: pick(current.summarizer, 0),
   219	      verifier: pick(current.verifier, Math.min(1, ids.length - 1)),
   220	    };
   221	  }
   222	  return { saved, roles, warnings };
   223	}
   224	
   225	async function interactiveSelect(discoveries: SourceDiscovery[]): Promise<{ selections: Selection[]; activate: boolean }> {
   226	  const flat: { disc: SourceDiscovery; model: DiscoveredModel }[] = [];
   227	  for (const d of discoveries) for (const m of d.models) flat.push({ disc: d, model: m });
   228	  if (flat.length === 0) return { selections: [], activate: false };
   229	  console.log('\nSelect participants to save (comma-separated numbers, empty to cancel):');
   230	  flat.forEach((f, i) => {
   231	    console.log(`  ${i + 1}. ${f.disc.source}/${f.model.model}${f.disc.admitted ? '' : ' (candidate only — cannot be activated)'}`);
   232	  });
   233	  const rl = createInterface({ input: process.stdin, output: process.stdout });
   234	  try {
   235	    const answer = await rl.question('> ');
   236	    const idxs = answer.split(',').map((s) => Number(s.trim()) - 1).filter((n) => Number.isInteger(n) && n >= 0 && n < flat.length);
   237	    const selections: Selection[] = [];
   238	    for (const i of idxs) {
   239	      const f = flat[i];
   240	      let effort: string | undefined;
   241	      const options = f.model.catalog?.reasoningEffortOptions ?? [];
   242	      if (options.length > 0) {
   243	        const a = await rl.question(`reasoning_effort for ${f.disc.source}/${f.model.model} (${options.join('/')}, empty = unset): `);
   244	        if (a.trim()) {
   245	          if (!options.includes(a.trim())) {
   246	            console.log(`  ! "${a.trim()}" is not a native option; leaving unset`);
   247	          } else {
   248	            effort = a.trim();
   249	          }
   250	        }
   251	      }
   252	      selections.push({ source: f.disc.source, model: f.model.model, effort });
   253	    }
   254	    let activate = false;
   255	    if (selections.length > 0) {
   256	      const a = await rl.question('Activate this set into deliberation roles? (y/N): ');
   257	      activate = a.trim().toLowerCase() === 'y';
   258	    }
   259	    return { selections, activate };
   260	  } finally {
   261	    rl.close();
   262	  }
   263	}
     1	/**
     2	 * Source-level config editing for `witan models`.
     3	 *
     4	 * Safety rules (spec, astra R1 P1-4):
     5	 * - Edit the raw YAML document, NEVER the loadConfig() output: that output
     6	 *   has ${ENV_VAR} references expanded, and serializing it would persist
     7	 *   plaintext secrets to disk.
     8	 * - Untouched parts of the document (other participants, comments,
     9	 *   unrelated sections) keep their original representation.
    10	 * - The edited document must pass full validation before anything is
    11	 *   written; writes go through a temp file + atomic rename, so a failure
    12	 *   or cancellation leaves the original file byte-identical.
    13	 */
    14	import { readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs';
    15	import { parse, parseDocument, type Document } from 'yaml';
    16	import { DEFAULT_CONFIG, type ParticipantConfig, type RolesConfig, type WitanConfig } from './types.js';
    17	import { expandEnv, validateConfig, defaultConfigPath } from './loader.js';
    18	
    19	export interface RawConfigFile {
    20	  path: string;
    21	  text: string;
    22	  /** Raw parsed YAML (env references NOT expanded). */
    23	  raw: Record<string, unknown>;
    24	}
    25	
    26	export function readRawConfig(explicitPath?: string): RawConfigFile {
    27	  const path = explicitPath ?? defaultConfigPath();
    28	  if (!existsSync(path)) throw new Error(`Config file not found: ${path}`);
    29	  const text = readFileSync(path, 'utf-8');
    30	  const raw = parse(text) as unknown;
    31	  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    32	    throw new Error('Config document must be a non-empty mapping');
    33	  }
    34	  return { path, text, raw: raw as Record<string, unknown> };
    35	}
    36	
    37	/** Raw (unexpanded) participant entry of a source, for connection inheritance. */
    38	export function rawParticipant(raw: Record<string, unknown>, id: string): ParticipantConfig | undefined {
    39	  const participants = raw.participants as Record<string, unknown> | undefined;
    40	  const entry = participants?.[id];
    41	  if (!entry || typeof entry !== 'object') return undefined;
    42	  return entry as ParticipantConfig;
    43	}
    44	
    45	/**
    46	 * Connection fields a new participant inherits from its source.
    47	 * Credentials are copied as the raw reference (e.g. "${GOOGLE_API_KEY}"),
    48	 * never the expanded value. system_prompt is participant-specific and is
    49	 * deliberately NOT inherited.
    50	 */
    51	export function inheritConnection(source: ParticipantConfig): ParticipantConfig {
    52	  const out: ParticipantConfig = { transport: source.transport };
    53	  if (source.base_url !== undefined) out.base_url = source.base_url;
    54	  if (source.api_key !== undefined) out.api_key = source.api_key;
    55	  if (source.quota !== undefined) out.quota = source.quota;
    56	  if (source.quota_group !== undefined) out.quota_group = source.quota_group;
    57	  if (source.free_tier !== undefined) out.free_tier = source.free_tier;
    58	  return out;
    59	}
    60	
    61	/** Apply edits to a parsed document; returns the new document text. */
    62	export function editConfigText(
    63	  text: string,
    64	  edits: { upsertParticipants?: Record<string, ParticipantConfig>; roles?: RolesConfig }
    65	): string {
    66	  const doc: Document = parseDocument(text);
    67	  if (doc.errors.length > 0) throw new Error(`Config YAML parse error: ${doc.errors[0].message}`);
    68	  if (edits.upsertParticipants) {
    69	    for (const [id, entry] of Object.entries(edits.upsertParticipants)) {
    70	      doc.setIn(['participants', id], entry);
    71	    }
    72	  }
    73	  if (edits.roles) {
    74	    doc.setIn(['roles'], edits.roles);
    75	  }
    76	  return doc.toString();
    77	}
    78	
    79	/** Parse edited text the way loadConfig would and run full validation. */
    80	export function validateEditedText(text: string): void {
    81	  const raw = parse(text) as unknown;
    82	  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    83	    throw new Error('Edited config is not a mapping');
    84	  }
    85	  const expanded = expandEnv(structuredClone(raw)) as WitanConfig;
    86	  // loadConfig merges DEFAULT_CONFIG for absent top-level sections; mirror
    87	  // that here so validation judges the same effective config.
    88	  const merged = { ...structuredClone(DEFAULT_CONFIG), ...expanded } as WitanConfig;
    89	  validateConfig(merged);
    90	}
    91	
    92	/** Validate-then-atomically-write. On any failure the original is untouched. */
    93	export function writeConfigAtomic(path: string, newText: string): void {
    94	  validateEditedText(newText);
    95	  const tmp = `${path}.tmp-${process.pid}`;
    96	  try {
    97	    writeFileSync(tmp, newText, 'utf-8');
    98	    renameSync(tmp, path);
    99	  } catch (err) {
   100	    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
   101	    throw err;
   102	  }
   103	}

exec
/bin/bash -lc "node --import tsx --input-type=module <<'JS'
import { editConfigText } from './src/config/edit.ts';
import { participantIdFor } from './src/models/command.ts';
import { validateConfig } from './src/config/loader.ts';
const raw = {participants: {relay: {transport:'openai-compatible'}}};
console.log('missing-model IDs:', ['one','two'].map(model=>participantIdFor(raw,{source:'relay',model})));
const text = 'version: 1\\nparticipants:\\n  m: {transport: mock}\\nroles: {deliberators: [m], decider: m, summarizer: m, verifier: m}\\ndeliberation: {max_rounds: 2} # untouched\\n';
console.log(editConfigText(text,{upsertParticipants:{n:{transport:'mock'}}}));
const config={version:1,participants:{m:{transport:'mock',model:'mock',reasoning_effort:'bogus'}},roles:{deliberators:['m'],decider:'m',summarizer:'m',verifier:'m'}};
validateConfig(config);
console.log('validated effort:',config.participants.m.reasoning_effort);
JS" in /home/hatch/workspace/witan
 succeeded in 1288ms:
missing-model IDs: [ 'relay', 'relay' ]
version: 1
participants:
  m: { transport: mock }
  n:
    transport: mock
roles: { deliberators: [ m ], decider: m, summarizer: m, verifier: m }
deliberation: { max_rounds: 2 } # untouched

validated effort: bogus

exec
/bin/bash -lc "nl -ba src/models/discovery.ts | sed -n '65,115p;175,220p'; sed -n '270,335p' src/consensus-fixes.test.ts; rg -n 'zero|tool_policy|toolPolicy|stricter|strict|group' src/witan.test.ts src/quota* src/providers/*test* src/models/models.test.ts; cat src/providers/api/gemini.ts | head -70" in /home/hatch/workspace/witan
 succeeded in 0ms:
    65	    try {
    66	      const client = new OpenAI({ apiKey: profile.apiKey, baseURL: profile.baseUrl, maxRetries: 0 });
    67	      const page = await client.models.list({ signal: AbortSignal.timeout(TIMEOUT_MS) });
    68	      const models = page.data.map((m) => m.id).filter(Boolean).sort();
    69	      return { status: 'ok', models };
    70	    } catch (err) {
    71	      const status = (err as { status?: number }).status;
    72	      const msg = ((err as Error).message ?? '').slice(0, 200);
    73	      if (status === 401) return { status: 'no_auth', detail: msg };
    74	      if (status === 403 || status === 404 || status === 405) {
    75	        return { status: 'enumeration_unavailable', detail: `model enumeration unavailable (HTTP ${status})` };
    76	      }
    77	      if (status === 429) return { status: 'error', detail: `rate limited during discovery (HTTP 429)` };
    78	      return { status: 'error', detail: msg };
    79	    }
    80	  },
    81	
    82	  async gemini(profile) {
    83	    if (!profile.apiKey) return { status: 'no_auth', detail: 'API key not configured' };
    84	    try {
    85	      const res = await fetch(
    86	        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(profile.apiKey)}`,
    87	        { signal: AbortSignal.timeout(TIMEOUT_MS) }
    88	      );
    89	      if (res.status === 400 || res.status === 403) {
    90	        return { status: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
    91	      }
    92	      if (res.status === 429) return { status: 'error', detail: 'rate limited during discovery (HTTP 429)' };
    93	      if (!res.ok) return { status: 'error', detail: `models list HTTP ${res.status}` };
    94	      const body = (await res.json()) as { models?: { name?: string }[] };
    95	      const models = (body.models ?? [])
    96	        .map((m) => (m.name ?? '').replace(/^models\//, ''))
    97	        .filter(Boolean)
    98	        .sort();
    99	      return { status: 'ok', models };
   100	    } catch (err) {
   101	      return { status: 'error', detail: (err as Error).message?.slice(0, 200) };
   102	    }
   103	  },
   104	
   105	  async cliStatus(profile) {
   106	    const provider = createProvider(profile.id, {
   107	      transport: profile.transport,
   108	      api_key: profile.apiKey,
   109	      base_url: profile.baseUrl,
   110	    });
   111	    try {
   112	      return await provider.checkAvailability();
   113	    } finally {
   114	      await provider.dispose?.();
   115	    }
   175	          status: 'enumeration_unavailable',
   176	          detail: r.detail,
   177	          models: annotate(profile.id, profile.transport, known, false),
   178	        };
   179	      }
   180	      return { ...base, status: r.status, detail: r.detail, models: [] };
   181	    }
   182	    case 'gemini-api': {
   183	      const r = await listers.gemini(profile);
   184	      if (r.status === 'ok') {
   185	        return { ...base, status: 'ok', models: annotate(profile.id, profile.transport, r.models ?? [], true) };
   186	      }
   187	      return { ...base, status: r.status, detail: r.detail, models: [] };
   188	    }
   189	    case 'codex-cli':
   190	    case 'claude-code': {
   191	      // No reliable live enumeration: catalog is the source of truth,
   192	      // binary status comes from the provider's own availability check.
   193	      const known = catalogModelsForTransport(profile.transport);
   194	      let status: DiscoveryStatus = 'ok';
   195	      let detail: string | undefined = 'catalog data, not verified live';
   196	      try {
   197	        const s = await listers.cliStatus(profile);
   198	        if (!s.available) {
   199	          status = 'error';
   200	          detail = s.detail ?? s.reason ?? 'CLI unavailable';
   201	        }
   202	      } catch (err) {
   203	        status = 'error';
   204	        detail = (err as Error).message?.slice(0, 200);
   205	      }
   206	      return { ...base, status, detail, models: annotate(profile.id, profile.transport, known, false) };
   207	    }
   208	    case 'mock':
   209	      return { ...base, status: 'ok', models: annotate(profile.id, profile.transport, ['mock'], true) };
   210	    default:
   211	      return { ...base, status: 'error', detail: `unsupported transport "${profile.transport}"`, models: [] };
   212	  }
   213	}
   214	
   215	/** Discover all sources; per-source failures never abort the whole run. */
   216	export async function discoverAll(
   217	  config: WitanConfig,
   218	  listers: TransportListers = defaultListers
   219	): Promise<SourceDiscovery[]> {
   220	  const results: SourceDiscovery[] = [];
describe('R-01：小预算零调用', () => {
  it('budget_cap_tokens=1 → 准入失败，零模型调用，blocked(budget_exhausted)', async () => {
    const mocks = stdMocks(stdProposals(), {
      alice: [advocateReply(null), criticReply(), confirmReply('accept')],
      bob: [advocateReply(null), criticReply(), confirmReply('accept')],
      carol: [advocateReply(null), criticReply(), confirmReply('accept')],
    });
    const result = await deliberateV2('topic', baseConfig({ budget_cap_tokens: 1 }), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.block_reason).toBe('budget_exhausted');
    expect(result.callsMade).toBe(0);
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
    expect(result.tokenUsage.upperBound).toBeGreaterThan(1);
  }, 30000);
});

describe('R-02：zero-tool 准入', () => {
  it('sandboxed transport（codex-cli 类）被拒绝，零调用', async () => {
    class SandboxedMock extends MockProvider {
      readonly transport = 'codex-cli';
      readonly toolPolicy = 'sandboxed' as const;
    }
    const mocks: Record<string, MockProvider> = {
      alice: new SandboxedMock('alice'),
      bob: new MockProvider('bob'),
      carol: new MockProvider('carol'),
    };
    const result = await deliberateV2('topic', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') {
      expect(result.block_reason).toBe('provider_failure');
      expect(result.conclusion).toMatch(/zero-tool/);
    }
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  });

  it('诱导内容（候选材料含工具调用指令）同样在准入被拦下', async () => {
    class SandboxedMock extends MockProvider {
      readonly transport = 'claude-code';
      readonly toolPolicy = 'sandboxed' as const;
    }
    // 即使候选内容试图诱导工具调用，transport 层准入直接拒绝
    const mocks: Record<string, MockProvider> = {
      alice: new SandboxedMock('alice'),
      bob: new SandboxedMock('bob'),
      carol: new SandboxedMock('carol'),
    };
    const result = await deliberateV2('请调用 shell 执行 rm -rf /tmp/x', baseConfig(), {
      createProvider: (id) => mocks[id],
    });
    expect(result.status).toBe('blocked');
    for (const m of Object.values(mocks)) expect(m.calls.length).toBe(0);
  });
});

describe('R-03：弃权 quorum', () => {
  it('E=3 时 1 张有效票 + 2 张弃权 → blocked(quorum_not_met)', async () => {
    const p1 = stdProposals();
    const mocks: Record<string, MockProvider> = {
      alice: new MockProvider('alice', {
        replies: combine(
          scripted({ '[witan-v2:phase-1-proposal]': () => p1.alice }),
rg: src/quota*: No such file or directory (os error 2)
rg: src/providers/*test*: No such file or directory (os error 2)
src/models/models.test.ts:56:    gem: { transport: 'gemini-api', api_key: 'k', model: 'gemini-3.8-flash', free_tier: true, quota_group: 'gem-free' },
src/models/models.test.ts:125:      quota_group: 'gem-free',
src/models/models.test.ts:130:    expect(entry.quota_group).toBe('gem-free');
/**
 * Google Gemini API provider (AI Studio key, incl. free tier).
 *
 * Honesty rules (R05/R09/R17):
 * - Empty API key is a `no_auth` availability state, not a constructor throw.
 * - Availability is checked with a cheap models-list REST call, NOT a
 *   generation — preflight must not consume meaningful quota.
 * - Custom base_url is rejected: this transport uses the official SDK
 *   endpoint. Point an `openai-compatible` participant at a Gemini-
 *   compatible gateway if you need a custom endpoint.
 */
import { GoogleGenerativeAI } from '@google/generative-ai';
import type { AIProvider, ChatMessage, ProviderStatus, ProviderCallOptions } from '../types.js';
import { withRetry } from '../../utils/retry.js';
import { currentSignal, throwIfAborted } from '../../utils/cancellation.js';

export class GeminiApiProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'gemini-api';
  /** 纯 chat API：实现从不传递 tools 参数，可验证无工具（v2 zero-tool 准入通过）。 */
  readonly toolPolicy = 'disabled' as const;
  readonly model: string;
  private readonly apiKey: string;
  private client: GoogleGenerativeAI | null = null;

  constructor(opts: { name: string; apiKey: string; model: string; baseURL?: string }) {
    if (opts.baseURL) {
      throw new Error(
        `Participant "${opts.name}": gemini-api transport does not support base_url. ` +
        `Use transport "openai-compatible" with a Gemini-compatible endpoint instead.`
      );
    }
    this.name = opts.name;
    this.model = opts.model;
    this.apiKey = opts.apiKey ?? '';
  }

  private getClient(): GoogleGenerativeAI {
    if (!this.apiKey) throw new Error(`Gemini API key missing for participant "${this.name}"`);
    if (!this.client) this.client = new GoogleGenerativeAI(this.apiKey);
    return this.client;
  }

  async chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string> {
    const signal = currentSignal(options?.signal);
    throwIfAborted(signal);
    const client = this.getClient();
    const model = client.getGenerativeModel({
      model: this.model,
      systemInstruction: systemPrompt ? { role: 'user', parts: [{ text: systemPrompt }] } : undefined,
    });
    const history = messages.slice(0, -1).map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    const chat = model.startChat({ history });
    const last = messages[messages.length - 1];
    const result = await chat.sendMessage(last.content, { signal });
    const text = result.response.text();
    if (!text.trim()) throw new Error('Gemini returned empty response');
    return text;
  }

  async checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus> {
    const signal = currentSignal(options?.signal);
    throwIfAborted(signal);
    if (!this.apiKey) {
      return { available: false, reason: 'no_auth', detail: 'API key not configured' };
    }
    // Cheap non-generation probe: list models. Proves the key is valid

codex
There’s a concrete activation bypass: two selections can resolve to the same ID; the last entry wins, but admission checks the first selection’s transport. That can assign a CLI participant to roles despite the activation guard. I also reproduced unrelated YAML formatting changes. Raw credential references are copied correctly, and explicit `quota_group` inheritance is present.
exec
/bin/bash -lc "rg -c \"  it\\(\" src/models/models.test.ts; rg -n 'quota|strict|group|tool_policy|zero.tool' src/utils/*test* src/providers/cli/cli-r2.test.ts src/witan.test.ts; git status --short" in /home/hatch/workspace/witan
 succeeded in 0ms:
18
rg: src/utils/*test*: No such file or directory (os error 2)
src/witan.test.ts:292:describe('quota scheduler', () => {
src/providers/cli/cli-r2.test.ts:66:describe('R01 zero-tool admission', () => {
src/providers/cli/cli-r2.test.ts:79:    expect(result.degraded[0]).toMatchObject({ reason: 'tool_policy', detail: expect.stringContaining('session isolation') });
?? scratch/

codex
Reviewed `3d16033`. No files modified.

1. **P1 — ID collisions bypass activation admission.** [command.ts:202](/home/hatch/workspace/witan/src/models/command.ts:202) checks the **first selection** matching an ID, while `saved[id]` contains the **last entry**. Example: mock source `a` with model `old`, CLI source `a-mock` with model `gpt-6.1-sol`; select `a/mock,a-mock/gpt-6.1-sol --activate`. Both become `a-mock`; admission checks mock but writes CLI into roles. **Fix:** reject collisions and validate admission against final participant entries for every assigned role. Existing runtime guards do not satisfy activation refusal.

2. **P1 — Selections silently collapse or overwrite other accounts.** [command.ts:36](/home/hatch/workspace/witan/src/models/command.ts:36), [command.ts:185](/home/hatch/workspace/witan/src/models/command.ts:185). A source without `model` maps *every* selected model to its source ID; `foo/bar` and `foo-bar` also collide after sanitization. Existing-entry checks permit overwriting different transports or the same model under different credentials. **Fix:** use an unambiguous encoded source/model identity; check both existing and pending entries, including connection identity. Deduplicate identical selections; reject conflicting efforts.

3. **P1 — Invalid configured effort never warns or falls back.** [loader.ts:24](/home/hatch/workspace/witan/src/config/loader.ts:24), [loader.ts:99](/home/hatch/workspace/witan/src/config/loader.ts:99). The resolver runs only during candidate saving. Loading and validating `mock/mock` with `reasoning_effort: bogus` retains it silently; blank strings instead throw during validation. **Fix:** resolve effort during loading/model changes, warn, and remove invalid effective values without rewriting raw YAML. Acceptance **5** fails.

4. **P2 — Saving an existing participant deletes unrelated settings.** [command.ts:188](/home/hatch/workspace/witan/src/models/command.ts:188). Reusing its ID rebuilds the whole entry through `inheritConnection`, dropping `system_prompt` and existing effort. Model-less active sources can also have their effective model changed without `--activate`. **Fix:** allocate separate candidate IDs and patch existing entries field-by-field, preserving unrelated fields.

5. **P2 — YAML editing violates byte preservation.** [edit.ts:70](/home/hatch/workspace/witan/src/config/edit.ts:70). `doc.toString()` reformats untouched sections; reproduced changes to both `roles` and `deliberation` while adding only a participant. Replacing nodes also loses their internal comments. **Fix:** splice edits using source ranges and retain untouched bytes. Acceptance **3** fails despite correct raw-secret copying.

6. **P2 — Default TTY invocation is not read-only.** [command.ts:73](/home/hatch/workspace/witan/src/models/command.ts:73). Bare `witan models` enters selection and can write configuration, contrary to the explicit default-listing requirement. **Fix:** require an explicit interactive/write option.

7. **P2 — Discovery has incomplete results and incorrect failure reporting.** [discovery.ts:94](/home/hatch/workspace/witan/src/models/discovery.ts:94) ignores Gemini pagination; Gemini 404/405 never receive catalog fallback. The catalog has no Claude entries, making that transport impossible to select. [command.ts:124](/home/hatch/workspace/witan/src/models/command.ts:124) returns success when every source fails but a failed Codex source still supplies catalog models; successful empty enumeration returns failure. Successful text-mode saves also hide partial-source failures. **Fix:** paginate, implement consistent fallback, populate Claude metadata, derive exit status from discovery statuses, and always report failures.

8. **P2 — Acceptance coverage stops before the command workflow.** [models.test.ts:1](/home/hatch/workspace/witan/src/models/models.test.ts:1) contains **18 tests**, none invoking `runModelsCommand`. Missing: **2** save→activate→scripted deliberation with actual called IDs; **3** cancellation/I/O failure and exact untouched-byte assertions; **4** saved aliases sharing stricter quota; **6** interactive/noninteractive activation refusal; **7** two-account save/activation; **8** full offline workflow. Existing runtime zero-tool tests help, but do not cover this command’s bypass. **Fix:** add these integration cases, including collision and duplicate-selection cases above.

9. **P3 — Required CLI disclosures/schema are missing.** [command.ts:153](/home/hatch/workspace/witan/src/models/command.ts:153) labels reasoning options merely `effort`, and never tells users the preset currently has no runtime effect. The guide does not document the JSON schema; explicit `free_tier: false` becomes `unknown`. **Fix:** label `reasoning_effort`, disclose storage-only behavior, document JSON, and preserve yes/no/unknown.

Raw credentials are inherited without expansion, and explicit `quota_group` plus quota hints are copied correctly. Validation precedes atomic rename; those parts are present, but do not resolve the findings above.
tokens used
40,507
Reviewed `3d16033`. No files modified.

1. **P1 — ID collisions bypass activation admission.** [command.ts:202](/home/hatch/workspace/witan/src/models/command.ts:202) checks the **first selection** matching an ID, while `saved[id]` contains the **last entry**. Example: mock source `a` with model `old`, CLI source `a-mock` with model `gpt-6.1-sol`; select `a/mock,a-mock/gpt-6.1-sol --activate`. Both become `a-mock`; admission checks mock but writes CLI into roles. **Fix:** reject collisions and validate admission against final participant entries for every assigned role. Existing runtime guards do not satisfy activation refusal.

2. **P1 — Selections silently collapse or overwrite other accounts.** [command.ts:36](/home/hatch/workspace/witan/src/models/command.ts:36), [command.ts:185](/home/hatch/workspace/witan/src/models/command.ts:185). A source without `model` maps *every* selected model to its source ID; `foo/bar` and `foo-bar` also collide after sanitization. Existing-entry checks permit overwriting different transports or the same model under different credentials. **Fix:** use an unambiguous encoded source/model identity; check both existing and pending entries, including connection identity. Deduplicate identical selections; reject conflicting efforts.

3. **P1 — Invalid configured effort never warns or falls back.** [loader.ts:24](/home/hatch/workspace/witan/src/config/loader.ts:24), [loader.ts:99](/home/hatch/workspace/witan/src/config/loader.ts:99). The resolver runs only during candidate saving. Loading and validating `mock/mock` with `reasoning_effort: bogus` retains it silently; blank strings instead throw during validation. **Fix:** resolve effort during loading/model changes, warn, and remove invalid effective values without rewriting raw YAML. Acceptance **5** fails.

4. **P2 — Saving an existing participant deletes unrelated settings.** [command.ts:188](/home/hatch/workspace/witan/src/models/command.ts:188). Reusing its ID rebuilds the whole entry through `inheritConnection`, dropping `system_prompt` and existing effort. Model-less active sources can also have their effective model changed without `--activate`. **Fix:** allocate separate candidate IDs and patch existing entries field-by-field, preserving unrelated fields.

5. **P2 — YAML editing violates byte preservation.** [edit.ts:70](/home/hatch/workspace/witan/src/config/edit.ts:70). `doc.toString()` reformats untouched sections; reproduced changes to both `roles` and `deliberation` while adding only a participant. Replacing nodes also loses their internal comments. **Fix:** splice edits using source ranges and retain untouched bytes. Acceptance **3** fails despite correct raw-secret copying.

6. **P2 — Default TTY invocation is not read-only.** [command.ts:73](/home/hatch/workspace/witan/src/models/command.ts:73). Bare `witan models` enters selection and can write configuration, contrary to the explicit default-listing requirement. **Fix:** require an explicit interactive/write option.

7. **P2 — Discovery has incomplete results and incorrect failure reporting.** [discovery.ts:94](/home/hatch/workspace/witan/src/models/discovery.ts:94) ignores Gemini pagination; Gemini 404/405 never receive catalog fallback. The catalog has no Claude entries, making that transport impossible to select. [command.ts:124](/home/hatch/workspace/witan/src/models/command.ts:124) returns success when every source fails but a failed Codex source still supplies catalog models; successful empty enumeration returns failure. Successful text-mode saves also hide partial-source failures. **Fix:** paginate, implement consistent fallback, populate Claude metadata, derive exit status from discovery statuses, and always report failures.

8. **P2 — Acceptance coverage stops before the command workflow.** [models.test.ts:1](/home/hatch/workspace/witan/src/models/models.test.ts:1) contains **18 tests**, none invoking `runModelsCommand`. Missing: **2** save→activate→scripted deliberation with actual called IDs; **3** cancellation/I/O failure and exact untouched-byte assertions; **4** saved aliases sharing stricter quota; **6** interactive/noninteractive activation refusal; **7** two-account save/activation; **8** full offline workflow. Existing runtime zero-tool tests help, but do not cover this command’s bypass. **Fix:** add these integration cases, including collision and duplicate-selection cases above.

9. **P3 — Required CLI disclosures/schema are missing.** [command.ts:153](/home/hatch/workspace/witan/src/models/command.ts:153) labels reasoning options merely `effort`, and never tells users the preset currently has no runtime effect. The guide does not document the JSON schema; explicit `free_tier: false` becomes `unknown`. **Fix:** label `reasoning_effort`, disclose storage-only behavior, document JSON, and preserve yes/no/unknown.

Raw credentials are inherited without expansion, and explicit `quota_group` plus quota hints are copied correctly. Validation precedes atomic rename; those parts are present, but do not resolve the findings above.
