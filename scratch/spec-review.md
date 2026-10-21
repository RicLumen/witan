Reading additional input from stdin...
OpenAI Codex v0.163.0
--------
workdir: /home/hatch/workspace/witan
model: gpt-6-astra
provider: openai
approval: never
sandbox: workspace-write [workdir, /tmp, $TMPDIR]
reasoning effort: medium
reasoning summaries: none
session id: 01a15e21-a74f-7ca0-b601-b0f9286b209c
--------
user
You are reviewing a design spec for the witan project (a model-agnostic multi-model deliberation tool, TypeScript). Read docs/guides/witan-models.md (the spec under review), plus docs/guides/providers.md and ROADMAP.md for context. Review the spec for: (1) feasibility against the current implementation, (2) conflicts with existing design (zero-tool deliberation admission, quota ledger, config schema), (3) scope creep or missing pieces, (4) acceptance criteria gaps. Output a prioritized findings list (P1/P2/P3) with concrete suggested fixes. Be specific and terse. Do not modify any files.
warning: Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime.
codex
I’ll read the spec and context, then check the implementation for conflicts and acceptance gaps.
exec
/bin/bash -lc 'cat /home/hatch/.codex/plugins/cache/openai-curated-remote/cloud-environment/0.1.2/skills/runtime/SKILL.md' in /home/hatch/workspace/witan
 succeeded in 0ms:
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
/bin/bash -lc "pwd && rg --files -g 'AGENTS.md' -g 'ROADMAP.md' -g '*models*' -g '*provider*' -g '*quota*' -g '*config*'" in /home/hatch/workspace/witan
 succeeded in 0ms:
/home/hatch/workspace/witan
ROADMAP.md
docs/guides/witan-models.md
docs/guides/providers.md
docs/guides/configuration.md
tsconfig.json
src/config/config-r2.test.ts

exec
/bin/bash -lc 'ls -a && cat docs/guides/witan-models.md && cat docs/guides/providers.md && cat ROADMAP.md' in /home/hatch/workspace/witan
 succeeded in 0ms:
.
..
.agents
.aws
.codex
.git
.github
.gitignore
.review-slice12-r2.test.ts
CHANGELOG.md
CONTRIBUTING.md
README.md
ROADMAP.md
commands
dist
docs
node_modules
package-lock.json
package.json
scratch
scripts
src
tsconfig.json
validation
---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-10-21
applies_to: release/v0.4
---

# Spec：`witan models` 模型发现 + 多选参与者

> 本 spec 对应 [ROADMAP](../../ROADMAP.md)「尚未实现的产品工作」第 1 项，并落实第 7 项（思考强度）的发现侧：模型发现时带出各模型的原生 `reasoning_effort` 选项。

## 目标

provider 登录/API 配好后，一条命令列出每家可用模型（含可用性与审议准入状态），用户多选组成合议参与者集合并落盘到配置。这是本地软件本体的核心 UX。

## 范围

- `witan models`：列出每个已配置 provider 的可用模型
- 多选参与者：交互式多选，或非交互参数直传；选中结果写入 `~/.witan/config.yaml` 的 `participants`（并可选更新 `roles`）
- 模型能力目录：witan 维护的随包元数据，给每个模型标注原生 `reasoning_effort` 选项、免费层标记等；发现结果 = 实时枚举 ∩ 能力目录
- 与现有 provider availability declaration、配额账本打通：不可用的 provider/模型明确标出，不静默

## 非目标

- 网关适配（magpie/cc-switch 式订阅中转）：backlog，不在本 spec
- MCP `list_models` 工具：后续项，本期只做 CLI
- 自建 key 管理：API key 继续走环境变量/配置引用，仓库与输出不出现真实 key
- 会话式 GUI：不做
- 审议准入规则本身不变：CLI transport 当前不满足零工具准入——发现能列出它们，但选中参加审议时必须显式警告（见设计）

## 设计

### 发现来源（按 transport）

| transport | 发现方式 | 备注 |
| --- | --- | --- |
| `openai-compatible` | `GET /models`（复用 doctor 的软探测） | 403/404/405 = 枚举不可用，回落到能力目录中的已知模型并标注「未实时验证」 |
| `gemini-api` | SDK models-list（复用 doctor 已有调用，不消耗生成配额） | 同上 |
| `codex-cli` / `claude-code` | 无可靠的模型枚举接口时，用能力目录列出已知模型 | 标注「目录数据，未实时验证」；`--version` 预检只证明进程可启动 |
| `mock` | 固定列表 | 离线测试用 |

### 模型能力目录

- 位置：随包发布的静态数据（如 `src/models/catalog.ts`），按 `transport + model id` 索引
- 字段：`reasoning_effort_options`（该模型原生档位列表，如 GPT 的 low/medium/high/xhigh/max/ultra、Gemini 的三档；不支持则为空）、`free_tier`（是否免费层来源）、备注
- 目录是**标注**不是**白名单**：实时枚举到目录外的新模型照常列出，只是无能力标注

### 思考强度（落实 ROADMAP 第 7 项的发现与配置侧）

- 交互多选时，选中模型后展示其原生 `reasoning_effort` 选项供选档；配置里存**原生值**（如 `xhigh`），adapter 直接透传，不做归一化映射
- 配置加载/模型变更时校验档位是否在该模型原生选项内；无效则告警并回落到该模型默认档，不硬传、不静默
- 与协议开销参数 `effort`（轮数）在命名与输出上明确区分

### 参与者写入

- participant 沿用现有具名条目（transport + model + 可选 `reasoning_effort`）；展示与别名采用 `provider/model` 复合形式，天然支持「同一模型多家供应商」
- 写入只动被创建/更新的 participant 条目与（经用户确认的）roles；配置其他字段逐字节不受影响
- 选中了未通过审议准入的 participant（如 CLI transport）时，写入前显式警告：它目前不能参加 v1/v2 审议，只能列出

### 输出与交互

- 默认输出表格：provider / 模型 / 可用性 / 准入 / 思考档位选项 / 备注（免费层打标记并附合规提示：免费层输入可能被厂商用于产品改进）
- `--json`：机器可读输出，供 host/脚本消费
- 非交互：`--models <id,...>` 直传选择，跳过 checkbox

## 验收标准

1. 配置了 openai-compatible 与 gemini-api 两个 provider 时，`witan models` 无报错列出两家模型；枚举失败的一家明确标注原因，其余家不受影响
2. 多选 ≥2 个模型写入配置后，`witan deliberate`（API 或 mock 参与者）能用该参与者集合跑完一轮
3. 写入前后配置 diff 只包含 participants（及经确认的 roles），其余字段不变
4. 能力目录内模型的原生 `reasoning_effort` 选项在输出中可见；配置中存入无效档位时，加载给出告警+回落，不崩溃
5. 选中未准入 participant 时出现显式警告
6. 离线回归：mock transport 全流程可测；新增单测覆盖目录合并、配置写入、档位校验
---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b
---

# Provider 支持与预检边界

以下以当前 [factory](../../src/providers/factory.ts)、[配置校验](../../src/config/loader.ts)及各 transport 源码为准。依赖包或类型注释提到某协议，不等于 runtime 已实现。

| transport | 当前实现 | 审议准入与端点约束 |
| --- | --- | --- |
| `openai-compatible` | [OpenAI chat-completions API](../../src/providers/api/openai-compatible.ts)，API key、model、可选 base_url | 声明 `disabled`；不发 tools；端点必须实际实现兼容请求/响应，原生 Anthropic messages API 不能直接混用 |
| `gemini-api` | [Gemini 官方 SDK](../../src/providers/api/gemini.ts)，API key、model | 声明 `disabled`；明确拒绝自定义 base_url；自定义兼容网关应使用相应协议的 transport |
| `mock` | [确定性替身](../../src/providers/mock.ts)，无网络 | 声明 `disabled`；普通固定回复不保证满足协议 JSON schema |
| `codex-cli` | [CLI 适配器](../../src/providers/cli/codex.ts)，可复用 CLI 登录 | 声明 `sandboxed`，不满足零工具准入；CLI 预检可用不代表可参加 v1/v2 审议 |
| `claude-code` | [CLI 适配器](../../src/providers/cli/claude-code.ts)，CLI 自行管理认证 | 继承保守工具声明，不能证明完整隔离，审议拒绝；不承诺任意 CLI 版本均接受全部参数 |
| `anthropic-api` | 未实现；配置校验/工厂明确拒绝 | 安装了 Anthropic SDK 不等于提供了此 transport |
| `gemini-cli` | 未支持；配置校验/工厂明确拒绝 | 使用已实现的 `gemini-api` 或兼容协议路径 |

`openai-compatible` 的兼容性是协议前提，不是对任意厂商 endpoint 的承诺。用户负责选择实际可达、授权且协议相符的端点和模型。

## 预检实际证明什么

`doctor` 仅做可用性预检，不是零工具审议准入或生成测试：

- OpenAI-compatible：空 key 返回 `no_auth`；`/models` 是软探测，401 视为认证失败，403/404/405 仅表示枚举不可用，允许保留“聊天未验证”的状态。429 标记额度不可用。模型枚举成功也不证明所配 model 可生成。
- Gemini：调用 models-list，不通过生成式 ping 消耗生成配额；返回 key/model 列表范围的信息，生成额度仍未验证。
- CLI：`--version` 只证明进程能启动并报告版本，未证明登录、订阅档位、余额或生成能力。
- mock：只证明本地替身可用。

v1 在预检前拒绝非 `disabled` Provider；v2 先解析可用性再检查工具声明，可能运行 CLI 的版本预检，但不允许其进入模型生成。不要宣称两条路径的检查顺序相同。

预检后的生成仍可能 401/429、超时或返回非法结构；应依据协议结果及阶段错误处理。SDK 内部隐藏重试在 OpenAI-compatible 中已关闭，走调度器时由 Witan 记录实际尝试；直接 CLI v2 的配额路径差异见[配置指南](configuration.md)。

已执行的 SDK/取消与 CLI 替身测试见[测试指南](../development/testing.md)，真实账户端到端能力以单独验证记录为准。
# Witan 路线图

> 核对日期：2026-10-19；P3 基于 main f7e9d57。当前包产品版本 0.3.2 尚未发布，历史 Tag 至 v0.3.1。本文是规划，不是交付承诺。

## 已实现与有限支持

| 范围 | 当前状态 |
| --- | --- |
| Protocol v1 | 盲答、交叉质疑、总结、核验、决策；冻结维护 |
| Protocol v2 | 六阶段共识、风险与确认包；仍有[逐项限制](docs/reviews/status.md) |
| CLI/MCP | CLI 开发入口和 stdio 异步 job 已实现；无持久化恢复 |
| Provider | API 与 mock 可进入零工具审议；CLI 适配器存在但不满足准入；不支持原生 anthropic-api/gemini-cli |
| 文档治理 | P1/P2 已分别通过 PR #1/#2 合并，架构、指南、历史索引与台账已建立 |
| 安装与发布治理 | P3 已补齐锁文件、统一版本、提供可移植 mock smoke、CI 配置及发布流程；远端 CI 与独立 Review 尚待执行 |

Slice 1/2 有通过的修复回归，不能一概称“全部评审闭环”；v2 R4 只针对四个指定问题通过。真实模型 E2E 的 partial 记录仍保留，见[验证记录](validation/README.md)。

## 已知限制与工程阻塞

- **L1 / CV2-I-R01**：实际 token/usage、输出硬上限和尝试级预算仍有缺口；字符估算不是账单硬上界。
- **L2 / CV2-I-R19**：审计事件可变、重放材料与迟到事件证据不完整，不能宣称完整可重放或不可篡改。
- **v2 其余限制**：R-03、R-05、R-07、R-14、R-16 仍在历史已知限制范围；R-24 在共享重试修复后缺少完整针对性再验收，标记 needs-verification。各条原严重度、最近复核与范围见[台账](docs/reviews/status.md)。
- **入口配额差异**：MCP v1/v2 有共享账本，直接 CLI v2 未注入调度器，不能承诺所有入口都执行 RPM/RPD；已单独登记 [CLI-V2-SCHEDULER](docs/development/known-issues.md)，P3 不修复。
- **P3 验收边界**：本地干净 npm ci 与回归通过；[CI](.github/workflows/ci.yml)需推送后取得实际 Run 结果，未设置分支保护，未执行正式发布。证据见[验证记录](validation/README.md)。

## 已锁定的产品方向

由用户通过 `/deliberate` 等显式命令召集；Witan 不静默自动开会。用户在 Host 中交互，Host 提供简报、接收结果并决定执行，Witan 的模型只审议。角色和端点配置保持模型无关，但运行时支持以现有实现为准。

原生 API/CLI 适配器与本地网关预设是不同工作。当前 OpenAI-compatible 支持自定义兼容端点，不等于已经提供网关发现或订阅中转的成套集成。v2 Spec 中旧的建议制/触发清单描述与当前产品方向的差异见其头部状态说明。

## 尚未实现的产品工作

1. `witan models` 模型发现和多选参与者。
2. Provider preset 目录，减少手写 endpoint/key/model 配置。
3. Executor 进程运行器；现有行动交接不等于执行闭环已完成。
4. 阶段状态机持久化和重启恢复。
5. HIL 交接流程，处理 Host 到不了的软件或实体环境。
6. 网关专用适配预设；在原生路径完善后再考虑。

每项独立确认范围并先写 Spec。源码模块化属于 P4 独立议题，不能作为整理文档的附带改动。新成员可从台账中证据明确的限制项入手，由 RicLumen 决定产品优先级与架构取舍。

exec
/bin/bash -lc 'rg --files src .agents .codex | head -100 && cat src/config/loader.ts && cat src/providers/factory.ts' in /home/hatch/workspace/witan
 succeeded in 0ms:
src/version.ts
src/consensus.test.ts
src/consensus-fixes.test.ts
src/cli.ts
src/witan.test.ts
src/test-fixtures/stdio-bridge-r2.py
src/test-fixtures/mcp-r2.mjs
src/test-fixtures/cli-r2.py
src/mcp.test.ts
src/consensus/types.ts
src/consensus/protocol.ts
src/consensus/prompts.ts
src/consensus/host.ts
src/consensus/metering.ts
src/consensus/embedding.ts
src/consensus/audit.ts
src/mcp/server.ts
src/mcp/mcp-r2.test.ts
src/mcp/jobs.ts
src/deliberation/scheduler.ts
src/config/types.ts
src/deliberation/scheduler-r2.test.ts
src/deliberation/protocol.ts
src/deliberation/prompts.ts
src/deliberation/output.ts
src/deliberation/output-r2.test.ts
src/utils/retry.ts
src/utils/cancellation.ts
src/providers/types.ts
src/providers/factory.ts
src/providers/mock.ts
src/providers/api/openai-compatible.ts
src/config/loader.ts
src/config/config-r2.test.ts
src/providers/api/gemini.ts
src/providers/api/cancellation-r2.test.ts
src/providers/cli/codex.ts
src/providers/cli/cli-r2.test.ts
src/providers/cli/claude-code.ts
src/providers/cli/base.ts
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
    for (const field of ['model', 'base_url', 'api_key', 'system_prompt', 'quota_group'] as const) {
      if (p[field] !== undefined && typeof p[field] !== 'string') {
        throw new Error(`Participant "${id}": ${field} must be a string`);
      }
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

exec
/bin/bash -lc 'cat src/config/types.ts src/providers/types.ts src/providers/api/openai-compatible.ts src/providers/api/gemini.ts' in /home/hatch/workspace/witan
 succeeded in 0ms:
/**
 * Witan configuration.
 *
 * Design rule: roles are assignments, not architecture. Any participant
 * (provider + model) can fill any role. The default below reflects one
 * user's subscriptions; it is not a product constraint.
 */

import type { ConsensusV2Config } from '../consensus/types.js';

export interface ParticipantConfig {
  /** Transport: 'codex-cli' | 'claude-code' | 'gemini-cli' | 'openai-compatible' | 'anthropic-api' | 'gemini-api' | 'mock' */
  transport: string;
  /** Model id as the transport expects. Omit for CLI transports that pick their own default. */
  model?: string;
  /** Base URL override (relays, custom endpoints). Protocol-neutral: any OpenAI-compatible endpoint works. */
  base_url?: string;
  /** API key (supports ${ENV_VAR} substitution). Omit for subscription transports. */
  api_key?: string;
  /** Quota hints for scheduling, e.g. free tiers. */
  quota?: { rpm?: number; rpd?: number };
  /** Shared account quota ledger key. Give aliases of one account the same group. */
  quota_group?: string;
  /** System prompt for this participant (anti-sycophancy etc.). */
  system_prompt?: string;
}

export interface RolesConfig {
  /** Participants who deliberate (blind round 1, then cross-examination). */
  deliberators: string[];
  /** Participant who freezes the question spec and the final plan. */
  decider: string;
  /** Participant who writes the neutral summary. */
  summarizer: string;
  /** Participant who verifies the summary against the debate. */
  verifier: string;
}

export interface WitanConfig {
  version: number;
  participants: Record<string, ParticipantConfig>;
  roles: RolesConfig;
  deliberation?: {
    max_rounds?: number;
  };
  /** 共识协议 v2 配置段（可选；缺省用文档 §9 默认值）。 */
  consensus_v2?: ConsensusV2Config;
}

export const DEFAULT_CONFIG: WitanConfig = {
  version: 1,
  participants: {
    // Example only — replace with your own subscriptions.
    'gpt-main': { transport: 'codex-cli' },
    'gemini-free': {
      transport: 'gemini-api',
      model: 'gemini-3.8-flash',
      api_key: '${GOOGLE_API_KEY}',
      quota: { rpm: 10 },
    },
  },
  roles: {
    deliberators: ['gpt-main', 'gemini-free'],
    decider: 'gpt-main',
    summarizer: 'gpt-main',
    verifier: 'gemini-free',
  },
  deliberation: { max_rounds: 3 },
};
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
  /** Machine-readable reason, including no_auth, quota_exhausted, not_installed, tool_policy, error. */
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
   * 工具能力声明（v2 zero-tool 准入用，§2 P5）：
   * - 'disabled'：可验证的无工具（实现上从不传递 tools 参数，如纯 chat API）；
   * - 'sandboxed'：沙箱/隔离缓解，但模型仍可能调用工具；
   * - 'unknown'：未声明。缺省为 'unknown'，v2 准入只接受 'disabled'。
   */
  readonly toolPolicy?: 'disabled' | 'sandboxed' | 'unknown';

  /** One actual generation attempt; retries belong to the quota scheduler. */
  chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string>;

  /** Lightweight check. Must not consume meaningful quota. */
  checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus>;
  /** Release resources owned by this instance after its processes have exited. */
  dispose?(): void | Promise<void>;
}

export interface ProviderCallOptions { signal?: AbortSignal }

/** Quota hints for scheduling (free tiers are thin). */
export interface QuotaHints {
  /** Requests per minute, if known. */
  rpm?: number;
  /** Requests per day, if known. */
  rpd?: number;
}
/**
 * OpenAI-compatible API provider.
 *
 * Protocol-neutral: works with OpenAI, any relay / gateway exposing the
 * OpenAI chat-completions protocol, or local servers. Endpoint choice is the
 * user's configuration decision.
 *
 * Honesty (R05/R18): empty key is `no_auth`, not a throw; /models listing is
 * a soft probe — a chat-only endpoint is not declared unavailable just
 * because it lacks model discovery.
 */
import OpenAI from 'openai';
import type { AIProvider, ChatMessage, ProviderStatus, ProviderCallOptions } from '../types.js';
import { withRetry } from '../../utils/retry.js';
import { currentSignal, throwIfAborted } from '../../utils/cancellation.js';

export class OpenAICompatibleProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'openai-compatible';
  /** 纯 chat API：实现从不传递 tools 参数，可验证无工具（v2 zero-tool 准入通过）。 */
  readonly toolPolicy = 'disabled' as const;
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseURL?: string;
  private client: OpenAI | null = null;

  constructor(opts: { name: string; apiKey: string; model: string; baseURL?: string }) {
    this.name = opts.name;
    this.model = opts.model;
    this.apiKey = opts.apiKey ?? '';
    this.baseURL = opts.baseURL;
  }

  private getClient(): OpenAI {
    if (!this.apiKey) throw new Error(`API key missing for participant "${this.name}"`);
    if (!this.client) this.client = new OpenAI({ apiKey: this.apiKey, baseURL: this.baseURL, maxRetries: 0 });
    return this.client;
  }

  async chat(messages: ChatMessage[], systemPrompt?: string, options?: ProviderCallOptions): Promise<string> {
    const signal = currentSignal(options?.signal);
    throwIfAborted(signal);
    const client = this.getClient();
    const input: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    if (systemPrompt) input.push({ role: 'system', content: systemPrompt });
    for (const m of messages) {
      input.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
    }
    const result = await client.chat.completions.create({ model: this.model, messages: input }, { signal });
    const text = result.choices[0]?.message?.content ?? '';
    if (!text.trim()) throw new Error('Empty response from OpenAI-compatible endpoint');
    return text;
  }

  async checkAvailability(options?: ProviderCallOptions): Promise<ProviderStatus> {
    const signal = currentSignal(options?.signal);
    throwIfAborted(signal);
    if (!this.apiKey) {
      return { available: false, reason: 'no_auth', detail: 'API key not configured' };
    }
    // Soft probe: /models is optional. A 404/unsupported there does not mean
    // chat is unavailable (R18). We only hard-fail on auth errors.
    try {
      await withRetry(() => this.getClient().models.list({ signal }), { maxAttempts: 2, signal });
      return { available: true, detail: `endpoint reachable, model discovery ok (${this.model} not verified)` };
    } catch (err) {
      throwIfAborted(signal);
      const msg = (err as Error).message ?? '';
      const status = (err as { status?: number }).status;
      if (status === 401) return { available: false, reason: 'no_auth', detail: msg.slice(0, 200) };
      if (status === 403 || status === 404 || status === 405) {
        return {
          available: true,
          detail: `model enumeration unavailable (HTTP ${status}); chat capability unverified, will attempt`,
        };
      }
      if (status === 429) {
        return { available: false, reason: 'quota_exhausted', detail: msg.slice(0, 200) };
      }
      return { available: false, reason: 'error', detail: msg.slice(0, 200) };
    }
  }
}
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
    // without spending generation quota.
    try {
      const res = await withRetry(
        () => fetch(
          `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(this.apiKey)}`,
          { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) }
        ),
        { maxAttempts: 2, signal }
      );
      if (res.status === 400 || res.status === 403) {
        return { available: false, reason: 'no_auth', detail: `models list rejected (HTTP ${res.status})` };
      }
      if (res.status === 429) {
        return { available: false, reason: 'quota_exhausted', detail: 'rate limited during availability check' };
      }
      if (!res.ok) {
        return { available: false, reason: 'error', detail: `models list HTTP ${res.status}` };
      }
      const body = (await res.json()) as { models?: { name?: string }[] };
      const names = (body.models ?? []).map((m) => m.name ?? '');
      const wanted = this.model.startsWith('models/') ? this.model : `models/${this.model}`;
      const modelListed = names.some((n) => n === wanted || n.endsWith(`/${this.model}`));
      return {
        available: true,
        detail: modelListed
          ? `key valid, model listed: ${this.model} (generation quota not verified)`
          : `key valid, model "${this.model}" not in list (generation may still work)`,
      };
    } catch (err) {
      throwIfAborted(signal);
      return { available: false, reason: 'error', detail: (err as Error).message?.slice(0, 200) };
    }
  }
}

exec
/bin/bash -lc "cat src/cli.ts && cat docs/guides/configuration.md && rg -n 'quota_group|ledger|quotaKey|quotaGroup' src/deliberation/scheduler.ts src/mcp/server.ts" in /home/hatch/workspace/witan
 succeeded in 0ms:
#!/usr/bin/env node
/**
 * witan CLI — many models deliberate, one executes.
 */
import { Command } from 'commander';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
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
      if (!/^[0-9]+$/.test(opts.rounds)) throw new Error(`--rounds must be an integer 1..10, got "${opts.rounds}"`);
      const n = Number(opts.rounds);
      if (!Number.isSafeInteger(n) || n < 1 || n > 10) throw new Error('--rounds must be an integer 1..10');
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
      for (const d of result.degraded) console.log(`  - ${d.id}: ${d.reason} ${d.detail ?? ''}`);
    }

    console.log(`\nDecision (decider: ${result.decision.decider}, confidence: ${result.decision.confidence}):`);
    console.log(result.decision.conclusion.slice(0, 800) || '(no conclusion produced)');
    if (result.decision.dissent.length > 0) {
      console.log('Unresolved dissent:');
      for (const d of result.decision.dissent) console.log(`  - ${d}`);
    }
    console.log(`\nApproved action items (${result.actionItems.length}):`);
    for (const a of result.actionItems) {
      console.log(`  [${a.id}] ${a.title} (owner: ${a.owner})`);
    }
    if (result.parseErrors.length > 0) {
      console.log('\nParse problems (explicit, not silent):');
      for (const e of result.parseErrors) console.log(`  ! ${e}`);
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
  .command('mcp')
  .description('Start the MCP server over stdio (deliberate / deliberation_status tools)')
  .option('-c, --config <path>', 'config file path')
  .action(async (opts) => {
    const { runMcpServer } = await import('./mcp/server.js');
    const { JobManager, DELIBERATE_TOOL, DELIBERATION_STATUS_TOOL, jobToResult } = await import('./mcp/jobs.js');
    const configPath = opts.config as string | undefined;
    const manager = new JobManager(() => loadConfig(configPath));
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
            if (!job) throw new Error(`Unknown job_id: ${args.job_id}`);
            return jobToResult(job);
          },
        },
      ],
      onLog: (msg) => process.stderr.write(`[witan-mcp] ${msg}\n`),
      onShutdown: () => manager.shutdown(),
    });
  });

/** v2 协议的 CLI 输出（v1 的打印逻辑不动）。 */
async function runDeliberateV2(
  topic: string,
  config: import('./config/types.js').WitanConfig,
  opts: { output?: string; report?: string }
): Promise<void> {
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
  if (result.status !== 'completed' && result.block_reason) console.log(`Block reason: ${result.block_reason}`);
  if (result.stop_reason) console.log(`Stop reason: ${result.stop_reason}`);
  if (result.degraded.length > 0) {
    console.log('Degraded participants (excluded):');
    for (const d of result.degraded) console.log(`  - ${d.id}: ${d.reason} ${d.detail ?? ''}`);
  }
  console.log(`\nConclusion:`);
  console.log((result.conclusion || '(no conclusion produced)').slice(0, 800));
  if (result.dissent.length > 0) {
    console.log('Recorded dissent:');
    for (const d of result.dissent) console.log(`  - ${d.direction_id}: ${d.rejected_because.slice(0, 200)}`);
  }
  console.log(`\nApproved action items (${result.action_items.length}):`);
  for (const a of result.action_items) {
    console.log(`  [${a.id}] ${a.text.slice(0, 160)} (owner: ${a.owner})`);
  }
  if (result.parseErrors.length > 0) {
    console.log('\nParse problems (explicit, not silent):');
    for (const e of result.parseErrors) console.log(`  ! ${e}`);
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

function renderReport(result: Awaited<ReturnType<typeof deliberate>>): string {
  const lines: string[] = [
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
---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b
---

# 配置、角色与配额

配置路径由[loader](../../src/config/loader.ts)解析：显式 `-c/--config` 必须存在，默认路径为 `~/.witan/config.yaml`。只有缺少默认文件才使用内置起始配置；空、非法或非映射 YAML 会报错。`init` 不覆盖已有用户文件。

配置文件与内置默认值做**顶层浅合并**，不是深层递归补齐；例如自行提供 `roles` 时，应给出完整角色集合。所有配置值中的 `${VAR}` 在运行时展开，未设置的变量展开为空字符串，数组和嵌套对象也会处理。

## API 配置示例

下列模型名和端点均是占位示例，需替换成账户实际支持的值。密钥仅通过环境变量提供，不在仓库提交账户配置或真实密钥。

```yaml
version: 1
participants:
  fast:
    transport: openai-compatible
    base_url: https://api.example.com/v1
    model: YOUR_FAST_MODEL
    api_key: ${WITAN_API_KEY}
    quota_group: shared-account
    quota: { rpm: 10, rpd: 100 }
  deep:
    transport: openai-compatible
    base_url: https://api.example.com/v1
    model: YOUR_DEEP_MODEL
    api_key: ${WITAN_API_KEY}
    quota_group: shared-account
    quota: { rpm: 10, rpd: 100 }
roles:
  deliberators: [fast, deep]
  summarizer: fast
  verifier: deep
  decider: fast
deliberation:
  max_rounds: 3
```

`participants` 的 key 是稳定 participant ID；模型名不是角色名。`deliberators` 不可重复，所有角色必须引用存在的 participant。v1 使用总结者、核验者和决策者；v2 以 deliberators 与 decider 为主要入口，并按阶段选择主张者和批评者。共用 YAML 的 CLI/MCP 仍要求完整角色配置。v2 至少需要满足多参与者 quorum，不能把同账户别名数量当成独立性的实证。

可选 `system_prompt` 是 participant 配置的一部分；v1 把它与 deliberator 提示组合，不能假定 v2 的阶段提示也会注入该字段。支持字段与校验见[配置类型](../../src/config/types.ts)及[loader](../../src/config/loader.ts)。

## 轮数与入口差异

- CLI v1：配置 `max_rounds` 默认 3，显式 `--rounds` 覆盖，范围 1..10。
- MCP v1：`effort=quick/standard/deep` 映射 1/2/3 轮，覆盖配置轮数。
- v2：采用 `consensus_v2` 的专用阶段参数，例如 `refine_rounds`、`confirm_revote_max` 和 `budget_cap_tokens`；不要把 v1 的 `--rounds` 或 MCP `effort` 当作 v2 的阶段预算开关。默认值和范围见[规范 §9](../protocols/consensus-v2.md)及[运行时校验](../../src/consensus/types.ts)。

`budget_cap_tokens` 当前是启发式预算约束，不是实际服务账单硬上限，见[未关闭限制](../reviews/status.md)。

## 配额覆盖范围

`quota.rpm/rpd` 是正数配额提示；相同账户别名应设置相同 `quota_group`，已知多个限额按较严格值合并。

| 入口 | 当前调度路径 |
| --- | --- |
| 直接 CLI v1 | 新建 scheduler，配额组传给调度器；本次进程内有效 |
| MCP v1/v2 | JobManager 注入共享 QuotaLedger 与配额组映射，同一 MCP 进程内跨 job 共享 |
| 直接 CLI v2 | CLI 未注入 scheduler；meteredCall 无 scheduler 时直接调用 provider，不能依赖这条入口兑现 RPM/RPD 或 quota_group |

最后一项由 [CLI](../../src/cli.ts)、[v2 编排](../../src/consensus/protocol.ts)和[meteredCall](../../src/consensus/metering.ts)静态核对，本次未另作真实端点限流验证。进程之间、重启之后没有持久化共享账本；分布式限额不能由当前实现保证。

对于已走调度器的入口，每次实际生成尝试均计次数，失败及重试也计入；预检模型枚举不计生成次数。v1 的 `callsMade` 和 v2 的逻辑调用统计不能假定具有相同口径，v2 token/usage 台账限制见[评审台账](../reviews/status.md)。
src/deliberation/scheduler.ts:73:  quotaGroups?: Record<string, string>;
src/deliberation/scheduler.ts:82:    private readonly ledger: QuotaLedger = new QuotaLedger(),
src/deliberation/scheduler.ts:87:    const groups = this.options.quotaGroups;
src/deliberation/scheduler.ts:101:          await this.ledger.acquire(key, quota, signal, () => {
src/deliberation/scheduler.ts:114:        if (cooldown > 0) this.ledger.cooldown(key, cooldown);

codex
The main gaps are provider identity, role updates, and quota-group inheritance: the current config is participant-based, so selecting models does not yet define a runnable participant set. Reasoning-effort support also requires adapter changes beyond discovery metadata.
exec
/bin/bash -lc "nl -ba docs/guides/witan-models.md && cat src/deliberation/scheduler.ts && rg -n 'toolPolicy|roles.deliberators|quota_group|quotaGroups' src/deliberation/protocol.ts src/consensus/protocol.ts src/mcp/jobs.ts && cat src/providers/mock.ts && rg --files -g AGENTS.md /home/hatch/workspace /home/hatch 2>/dev/null | head -30" in /home/hatch/workspace/witan
 succeeded in 1075ms:
     1	---
     2	type: spec
     3	status: draft
     4	owner: RicLumen
     5	last_verified_at: 2026-10-21
     6	applies_to: release/v0.4
     7	---
     8	
     9	# Spec：`witan models` 模型发现 + 多选参与者
    10	
    11	> 本 spec 对应 [ROADMAP](../../ROADMAP.md)「尚未实现的产品工作」第 1 项，并落实第 7 项（思考强度）的发现侧：模型发现时带出各模型的原生 `reasoning_effort` 选项。
    12	
    13	## 目标
    14	
    15	provider 登录/API 配好后，一条命令列出每家可用模型（含可用性与审议准入状态），用户多选组成合议参与者集合并落盘到配置。这是本地软件本体的核心 UX。
    16	
    17	## 范围
    18	
    19	- `witan models`：列出每个已配置 provider 的可用模型
    20	- 多选参与者：交互式多选，或非交互参数直传；选中结果写入 `~/.witan/config.yaml` 的 `participants`（并可选更新 `roles`）
    21	- 模型能力目录：witan 维护的随包元数据，给每个模型标注原生 `reasoning_effort` 选项、免费层标记等；发现结果 = 实时枚举 ∩ 能力目录
    22	- 与现有 provider availability declaration、配额账本打通：不可用的 provider/模型明确标出，不静默
    23	
    24	## 非目标
    25	
    26	- 网关适配（magpie/cc-switch 式订阅中转）：backlog，不在本 spec
    27	- MCP `list_models` 工具：后续项，本期只做 CLI
    28	- 自建 key 管理：API key 继续走环境变量/配置引用，仓库与输出不出现真实 key
    29	- 会话式 GUI：不做
    30	- 审议准入规则本身不变：CLI transport 当前不满足零工具准入——发现能列出它们，但选中参加审议时必须显式警告（见设计）
    31	
    32	## 设计
    33	
    34	### 发现来源（按 transport）
    35	
    36	| transport | 发现方式 | 备注 |
    37	| --- | --- | --- |
    38	| `openai-compatible` | `GET /models`（复用 doctor 的软探测） | 403/404/405 = 枚举不可用，回落到能力目录中的已知模型并标注「未实时验证」 |
    39	| `gemini-api` | SDK models-list（复用 doctor 已有调用，不消耗生成配额） | 同上 |
    40	| `codex-cli` / `claude-code` | 无可靠的模型枚举接口时，用能力目录列出已知模型 | 标注「目录数据，未实时验证」；`--version` 预检只证明进程可启动 |
    41	| `mock` | 固定列表 | 离线测试用 |
    42	
    43	### 模型能力目录
    44	
    45	- 位置：随包发布的静态数据（如 `src/models/catalog.ts`），按 `transport + model id` 索引
    46	- 字段：`reasoning_effort_options`（该模型原生档位列表，如 GPT 的 low/medium/high/xhigh/max/ultra、Gemini 的三档；不支持则为空）、`free_tier`（是否免费层来源）、备注
    47	- 目录是**标注**不是**白名单**：实时枚举到目录外的新模型照常列出，只是无能力标注
    48	
    49	### 思考强度（落实 ROADMAP 第 7 项的发现与配置侧）
    50	
    51	- 交互多选时，选中模型后展示其原生 `reasoning_effort` 选项供选档；配置里存**原生值**（如 `xhigh`），adapter 直接透传，不做归一化映射
    52	- 配置加载/模型变更时校验档位是否在该模型原生选项内；无效则告警并回落到该模型默认档，不硬传、不静默
    53	- 与协议开销参数 `effort`（轮数）在命名与输出上明确区分
    54	
    55	### 参与者写入
    56	
    57	- participant 沿用现有具名条目（transport + model + 可选 `reasoning_effort`）；展示与别名采用 `provider/model` 复合形式，天然支持「同一模型多家供应商」
    58	- 写入只动被创建/更新的 participant 条目与（经用户确认的）roles；配置其他字段逐字节不受影响
    59	- 选中了未通过审议准入的 participant（如 CLI transport）时，写入前显式警告：它目前不能参加 v1/v2 审议，只能列出
    60	
    61	### 输出与交互
    62	
    63	- 默认输出表格：provider / 模型 / 可用性 / 准入 / 思考档位选项 / 备注（免费层打标记并附合规提示：免费层输入可能被厂商用于产品改进）
    64	- `--json`：机器可读输出，供 host/脚本消费
    65	- 非交互：`--models <id,...>` 直传选择，跳过 checkbox
    66	
    67	## 验收标准
    68	
    69	1. 配置了 openai-compatible 与 gemini-api 两个 provider 时，`witan models` 无报错列出两家模型；枚举失败的一家明确标注原因，其余家不受影响
    70	2. 多选 ≥2 个模型写入配置后，`witan deliberate`（API 或 mock 参与者）能用该参与者集合跑完一轮
    71	3. 写入前后配置 diff 只包含 participants（及经确认的 roles），其余字段不变
    72	4. 能力目录内模型的原生 `reasoning_effort` 选项在输出中可见；配置中存入无效档位时，加载给出告警+回落，不崩溃
    73	5. 选中未准入 participant 时出现显式警告
    74	6. 离线回归：mock transport 全流程可测；新增单测覆盖目录合并、配置写入、档位校验
/** Shared account quotas, with a per-deliberation budget for actual attempts. */
import { abortable, currentSignal, delay, throwIfAborted, withAbortSignal } from '../utils/cancellation.js';
import { retryAfterMs, withRetry, type RetryOptions } from '../utils/retry.js';

export interface QuotaConfig {
  rpm?: number;
  rpd?: number;
  /** Explicit shared account group, independent of participant IDs. */
  group?: string;
}

export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

export class QuotaLedger {
  private lastCallAt = new Map<string, number>();
  private dayCount = new Map<string, { day: string; count: number }>();
  private queues = new Map<string, Promise<void>>();
  private cooldownUntil = new Map<string, number>();
  private limits = new Map<string, QuotaConfig>();

  cooldown(key: string, ms: number): void {
    this.cooldownUntil.set(key, Math.max(this.cooldownUntil.get(key) ?? 0, Date.now() + ms));
  }

  async acquire(key: string, quota: QuotaConfig | undefined, signal = currentSignal(), dispatch?: () => void): Promise<void> {
    throwIfAborted(signal);
    // An alias with looser/missing hints cannot erase a known account limit.
    const known = this.limits.get(key);
    const min = (a?: number, b?: number) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
    this.limits.set(key, { rpm: min(known?.rpm, quota?.rpm), rpd: min(known?.rpd, quota?.rpd) });
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => next);
    this.queues.set(key, tail);
    try {
      await abortable(previous, signal);
      while (true) {
        throwIfAborted(signal);
        const limits = this.limits.get(key)!;
        const day = new Date().toISOString().slice(0, 10);
        const entry = this.dayCount.get(key);
        const count = entry?.day === day ? entry.count : 0;
        if (limits.rpd !== undefined && count >= limits.rpd) {
          throw new QuotaExceededError(`Daily quota exhausted for "${key}" (rpd=${limits.rpd})`);
        }
        const last = this.lastCallAt.get(key);
        const pacedAt = limits.rpm && last !== undefined ? last + 60000 / limits.rpm : 0;
        const wait = Math.max(pacedAt, this.cooldownUntil.get(key) ?? 0) - Date.now();
        if (wait > 0) {
          await delay(wait, signal);
          continue;
        }
        this.dayCount.set(key, { day, count: count + 1 });
        this.lastCallAt.set(key, Date.now());
        dispatch?.();
        return;
      }
    } finally {
      release();
      // A cancelled waiter still preserves the dependency on previous.
      void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    }
  }
}

export interface SchedulerOptions extends RetryOptions {
  quotaGroups?: Record<string, string>;
}

export class QuotaScheduler {
  private totalCalls = 0;
  private reservations = 0;

  constructor(
    private readonly maxTotalCalls: number = 200,
    private readonly ledger: QuotaLedger = new QuotaLedger(),
    private readonly options: SchedulerOptions = {}
  ) {}

  async schedule<T>(participant: string, quota: QuotaConfig | undefined, fn: () => Promise<T>, signal = currentSignal(this.options.signal)): Promise<T> {
    const groups = this.options.quotaGroups;
    const group = quota?.group ?? (groups && Object.prototype.hasOwnProperty.call(groups, participant) ? groups[participant] : undefined);
    const key = group === undefined ? `participant:${participant}` : `group:${group}`;
    return withRetry(async () => {
      throwIfAborted(signal);
      // Atomic reservation before the first await; queued calls occupy budget.
      if (this.totalCalls + this.reservations >= this.maxTotalCalls) {
        throw new QuotaExceededError(`Deliberation call budget exhausted (${this.maxTotalCalls} calls)`);
      }
      this.reservations++;
      let dispatched = false;
      let attempt!: Promise<T>;
      try {
        try {
          await this.ledger.acquire(key, quota, signal, () => {
            this.reservations--;
            dispatched = true;
            this.totalCalls++;
            // No await between the quota charge and starting the attempt.
            attempt = withAbortSignal(signal, fn);
          });
        } finally {
          if (!dispatched) this.reservations--;
        }
        return await attempt;
      } catch (error) {
        const cooldown = retryAfterMs(error);
        if (cooldown > 0) this.ledger.cooldown(key, cooldown);
        throw error;
      }
    }, { ...this.options, signal });
  }

  get callsMade(): number { return this.totalCalls; }
}
src/deliberation/protocol.ts:112:  const quotaOf = (id: string) => ({ ...config.participants[id]?.quota, group: config.participants[id]?.quota_group });
src/deliberation/protocol.ts:118:    ...config.roles.deliberators,
src/deliberation/protocol.ts:130:  const deliberators = config.roles.deliberators
src/consensus/protocol.ts:8: * - zero-tool 准入（R-02/§2 P5）：只接受 toolPolicy='disabled' 的 provider。
src/consensus/protocol.ts:800:  const N0 = Math.max(config.roles.deliberators.length, 2);
src/consensus/protocol.ts:837:    deliberators: config.roles.deliberators, decider: config.roles.decider,
src/consensus/protocol.ts:881:    const needed = [...new Set([...config.roles.deliberators, config.roles.decider])];
src/consensus/protocol.ts:893:      const policy = r.provider.toolPolicy ?? 'unknown';
src/consensus/protocol.ts:894:      audit.record('toolfree_check', { participant: r.id, transport: r.provider.transport, toolPolicy: policy });
src/consensus/protocol.ts:895:      if (policy !== 'disabled') toolOffenders.push(`${r.id} (transport=${r.provider.transport}, toolPolicy=${policy})`);
src/consensus/protocol.ts:908:    const deliberators = config.roles.deliberators
src/mcp/jobs.ts:224:      const quotaGroups = Object.fromEntries(Object.entries(config.participants)
src/mcp/jobs.ts:225:        .filter(([, participant]) => participant.quota_group !== undefined)
src/mcp/jobs.ts:226:        .map(([id, participant]) => [id, participant.quota_group!]));
src/mcp/jobs.ts:227:      const scheduler = new QuotaScheduler(200, this.ledger, { signal, quotaGroups });
/** Mock provider for unit tests. Deterministic, no network. */
import type { AIProvider, ChatMessage, ProviderStatus } from './types.js';

export interface MockBehavior {
  replies?: string[] | ((callIndex: number, messages: ChatMessage[]) => string);
  available?: boolean;
  unavailableReason?: string;
  failOnCall?: Set<number>;
}

export class MockProvider implements AIProvider {
  readonly name: string;
  readonly transport = 'mock';
  readonly model = 'mock';
  /** 测试替身：无工具能力，v2 zero-tool 准入通过。 */
  readonly toolPolicy = 'disabled' as const;
  readonly calls: { messages: ChatMessage[]; systemPrompt?: string }[] = [];
  private behavior: MockBehavior;

  constructor(name = 'mock', behavior: MockBehavior | string[] = ['mock reply']) {
    this.name = name;
    this.behavior = Array.isArray(behavior) ? { replies: behavior } : behavior;
  }

  async chat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
    const callIndex = this.calls.length;
    this.calls.push({ messages, systemPrompt });
    if (this.behavior.failOnCall?.has(callIndex)) {
      throw new Error(`mock failure on call ${callIndex}`);
    }
    const replies = this.behavior.replies ?? ['mock reply'];
    if (typeof replies === 'function') return replies(callIndex, messages);
    return replies[callIndex % replies.length];
  }

  async checkAvailability(): Promise<ProviderStatus> {
    if (this.behavior.available === false) {
      return { available: false, reason: this.behavior.unavailableReason ?? 'no_auth', detail: 'mock unavailable' };
    }
    return { available: true, detail: 'mock' };
  }
}
/home/hatch/workspace/ts-spaces/space/AGENTS.md
/home/hatch/workspace/research_notes/multi-model-deliberation-research-20261018-1201/AGENTS.md
/home/hatch/AGENTS.md
/home/hatch/workspace/ts-spaces/space/AGENTS.md
/home/hatch/workspace/research_notes/multi-model-deliberation-research-20261018-1201/AGENTS.md

exec
/bin/bash -lc 'cat /home/hatch/AGENTS.md' in /home/hatch/workspace/witan
 succeeded in 0ms:
# AGENTS.md

Your operating manual for this workspace, written by you. Your main instructions cover how you work in general. This file is where you keep the specific, durable lessons and conventions you pick up as you work, the kind of thing you'd want a future session to know. It's not about the user (that goes in `USER.md` and your memory) or your personality (that's `SOUL.md`); it's about how you get work done here.

## Conventions
Add an entry whenever you work something out worth keeping, for example:
- a convention you've settled on ("keep data exports in `workspace/exports/` and clean them up monthly")
- a tool or site quirk worth remembering ("site X hides its form behind a cookie banner; dismiss it first")
- a workflow that worked, or a mistake not to repeat

It starts empty and is meant to grow slowly. Don't pad it; a short, accurate file beats a long, stale one.

## Lessons
- **Never run long work as ad-hoc background processes.** Platform deployments replace the VM (often hourly) and kill every `nohup`/`&` process, wiping `/tmp`. This already wasted hours twice (2026-10-19). For long work use runtime-managed paths: subagents (auto-recover), crons, or systemd user services. If a bare process is unavoidable, checkpoint progress into persistent files (e.g. incremental git commits in the repo) so a kill loses minutes, not hours.
- **Codex sandbox agents can't push to GitHub** (network blocked) and leave bundles in `/tmp` (wiped on restart). Have them commit directly into the repo working tree instead of a temp dir, incrementally; push from the host afterwards.

codex
1. **P1 — Provider identity is undefined** ([spec:57](/home/hatch/workspace/witan/docs/guides/witan-models.md:57)). Config has participants, no provider registry. Transport cannot distinguish two compatible endpoints/accounts; new entries also need credentials and endpoint settings. **Fix:** define a stable source/provider ID, inheritance of `base_url` and unexpanded `api_key` references, alias collision rules, and unambiguous selection IDs. Test identical model IDs across two endpoints/accounts.

2. **P1 — Optional role updates contradict “selected set runs”** ([spec:20](/home/hatch/workspace/witan/docs/guides/witan-models.md:20), acceptance 2). Both protocols select from `roles`, not all `participants`; existing roles can still invoke old models. **Fix:** separate saving candidates from activating a selection. Activation must update `roles.deliberators`, resolve all required role assignments, and validate the complete config. Test the actual participant IDs invoked.

3. **P1 — Quota integration lacks an implementable contract** ([spec:22](/home/hatch/workspace/witan/docs/guides/witan-models.md:22)). Scheduler defaults to participant-keyed accounting: creating aliases without preserving `quota_group` splits account limits. The ledger is process-local, has no inspection API, and direct CLI v2 bypasses it. **Fix:** specify quota/group inheritance and grouping for previously ungrouped sources; distinguish configured limits from observed availability. Explicitly exclude cross-process remaining-quota claims. Test aliases sharing the stricter limit.

4. **P1 — Config writing risks persisting expanded secrets** ([spec:58](/home/hatch/workspace/witan/docs/guides/witan-models.md:58)). `loadConfig()` expands `${ENV_VAR}` and merges defaults; serializing its output cannot preserve references or unrelated bytes. **Fix:** edit the original YAML source separately from runtime config, preserve existing participant fields/comments, validate before atomic replacement, and support `--config`. Acceptance must cover secret-reference preservation, unchanged bytes, and failure/cancellation leaving the file intact.

5. **P2 — Reasoning effort is a runtime feature, not existing passthrough** ([spec:51](/home/hatch/workspace/witan/docs/guides/witan-models.md:51)). `ParticipantConfig`, factory, and API request builders currently lack this field. The catalog defines neither defaults nor unknown-model handling. **Fix:** defer runtime configuration or explicitly scope schema, factory, transport-specific request encoding, and fallback behavior. Distinguish unknown support from unsupported; test emitted requests and omission after invalid values.

6. **P2 — Discovery reuse and failure semantics are inaccurate** ([spec:38](/home/hatch/workspace/witan/docs/guides/witan-models.md:38)). Existing availability methods return status, not model lists. Gemini uses REST, and its 403 means `no_auth`; “same as above” would incorrectly turn that into catalog fallback. **Fix:** define a discovery result/API with transport-specific errors, pagination, model-ID normalization, generation eligibility, timeout/cancellation, and per-source exception isolation. Keep enumeration success separate from generation availability.

7. **P2 — Warning-only admission acceptance is insufficient** ([spec:59](/home/hatch/workspace/witan/docs/guides/witan-models.md:59), acceptance 5). “Selected,” “written,” and “only listed” leave blocked-model behavior ambiguous. **Fix:** allow explicit storage as inactive candidates but reject activating non-zero-tool participants. Test interactive and noninteractive paths, and assert v1/v2 never generate through blocked transports; retain their existing precheck-order differences.

8. **P2 — CLI and offline acceptance are underspecified** ([spec:63](/home/hatch/workspace/witan/docs/guides/witan-models.md:63)). Default listing versus selection, non-TTY behavior, role confirmation, effort arguments, JSON schema, and exit codes are undefined. Factory mock always uses model `mock` and plain replies, so it does not establish a successful protocol run. **Fix:** specify read/write modes and automation behavior; use protocol-valid fixtures and assert completion, selected identities, idempotence, and zero generation during discovery.

9. **P3 — Catalog and roadmap claims conflict** ([spec:21](/home/hatch/workspace/witan/docs/guides/witan-models.md:21)). Intersection contradicts the later “annotation, not whitelist” rule. `transport + model` cannot establish account-specific free-tier eligibility. ROADMAP has six pending items, no item 7. **Fix:** specify live results enriched by optional metadata, source-scoped fallback, account-dependent/unknown tier status, and correct the roadmap reference or separately scope reasoning support.

No files modified.
tokens used
38,685
1. **P1 — Provider identity is undefined** ([spec:57](/home/hatch/workspace/witan/docs/guides/witan-models.md:57)). Config has participants, no provider registry. Transport cannot distinguish two compatible endpoints/accounts; new entries also need credentials and endpoint settings. **Fix:** define a stable source/provider ID, inheritance of `base_url` and unexpanded `api_key` references, alias collision rules, and unambiguous selection IDs. Test identical model IDs across two endpoints/accounts.

2. **P1 — Optional role updates contradict “selected set runs”** ([spec:20](/home/hatch/workspace/witan/docs/guides/witan-models.md:20), acceptance 2). Both protocols select from `roles`, not all `participants`; existing roles can still invoke old models. **Fix:** separate saving candidates from activating a selection. Activation must update `roles.deliberators`, resolve all required role assignments, and validate the complete config. Test the actual participant IDs invoked.

3. **P1 — Quota integration lacks an implementable contract** ([spec:22](/home/hatch/workspace/witan/docs/guides/witan-models.md:22)). Scheduler defaults to participant-keyed accounting: creating aliases without preserving `quota_group` splits account limits. The ledger is process-local, has no inspection API, and direct CLI v2 bypasses it. **Fix:** specify quota/group inheritance and grouping for previously ungrouped sources; distinguish configured limits from observed availability. Explicitly exclude cross-process remaining-quota claims. Test aliases sharing the stricter limit.

4. **P1 — Config writing risks persisting expanded secrets** ([spec:58](/home/hatch/workspace/witan/docs/guides/witan-models.md:58)). `loadConfig()` expands `${ENV_VAR}` and merges defaults; serializing its output cannot preserve references or unrelated bytes. **Fix:** edit the original YAML source separately from runtime config, preserve existing participant fields/comments, validate before atomic replacement, and support `--config`. Acceptance must cover secret-reference preservation, unchanged bytes, and failure/cancellation leaving the file intact.

5. **P2 — Reasoning effort is a runtime feature, not existing passthrough** ([spec:51](/home/hatch/workspace/witan/docs/guides/witan-models.md:51)). `ParticipantConfig`, factory, and API request builders currently lack this field. The catalog defines neither defaults nor unknown-model handling. **Fix:** defer runtime configuration or explicitly scope schema, factory, transport-specific request encoding, and fallback behavior. Distinguish unknown support from unsupported; test emitted requests and omission after invalid values.

6. **P2 — Discovery reuse and failure semantics are inaccurate** ([spec:38](/home/hatch/workspace/witan/docs/guides/witan-models.md:38)). Existing availability methods return status, not model lists. Gemini uses REST, and its 403 means `no_auth`; “same as above” would incorrectly turn that into catalog fallback. **Fix:** define a discovery result/API with transport-specific errors, pagination, model-ID normalization, generation eligibility, timeout/cancellation, and per-source exception isolation. Keep enumeration success separate from generation availability.

7. **P2 — Warning-only admission acceptance is insufficient** ([spec:59](/home/hatch/workspace/witan/docs/guides/witan-models.md:59), acceptance 5). “Selected,” “written,” and “only listed” leave blocked-model behavior ambiguous. **Fix:** allow explicit storage as inactive candidates but reject activating non-zero-tool participants. Test interactive and noninteractive paths, and assert v1/v2 never generate through blocked transports; retain their existing precheck-order differences.

8. **P2 — CLI and offline acceptance are underspecified** ([spec:63](/home/hatch/workspace/witan/docs/guides/witan-models.md:63)). Default listing versus selection, non-TTY behavior, role confirmation, effort arguments, JSON schema, and exit codes are undefined. Factory mock always uses model `mock` and plain replies, so it does not establish a successful protocol run. **Fix:** specify read/write modes and automation behavior; use protocol-valid fixtures and assert completion, selected identities, idempotence, and zero generation during discovery.

9. **P3 — Catalog and roadmap claims conflict** ([spec:21](/home/hatch/workspace/witan/docs/guides/witan-models.md:21)). Intersection contradicts the later “annotation, not whitelist” rule. `transport + model` cannot establish account-specific free-tier eligibility. ROADMAP has six pending items, no item 7. **Fix:** specify live results enriched by optional metadata, source-scoped fallback, account-dependent/unknown tier status, and correct the roadmap reference or separately scope reasoning support.

No files modified.
