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
session id: 01a15e31-3db9-76b1-81dc-2a90ac369f3f
--------
user
You are reviewing GitHub PR #6 in the witan repo (docs-only change to ROADMAP.md, branch docs/protocol-mode-decision vs base release/v0.4). Run 'git diff release/v0.4...HEAD' to see the change. Context: the additions record three product decisions: (1) protocol v1/v2 coexist, user picks via mode switch; (2) reasoning_effort tunable per participant with native-value passthrough and a model capabilities catalog; (3) empirical tuning of v1 rounds vs quality vs token cost. Review for: (1) internal consistency with the rest of ROADMAP.md and docs/ (check claims against the actual repo state, e.g. what witan models / reasoning support exists today), (2) wording that overpromises or contradicts the frozen-v1 policy, (3) anything in the decisions that is underspecified to the point of being misleading. Output prioritized findings (P1/P2/P3) with concrete fixes, terse. Do not modify any files.
warning: Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime.
codex
I’ll inspect the diff and check its claims against the roadmap, docs, and current model/reasoning support.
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
/bin/bash -lc 'git diff release/v0.4...HEAD' in /home/hatch/workspace/witan
 succeeded in 45ms:
diff --git a/ROADMAP.md b/ROADMAP.md
index 492065c..07d630c 100644
--- a/ROADMAP.md
+++ b/ROADMAP.md
@@ -27,6 +27,8 @@ Slice 1/2 有通过的修复回归，不能一概称“全部评审闭环”；v
 
 由用户通过 `/deliberate` 等显式命令召集；Witan 不静默自动开会。用户在 Host 中交互，Host 提供简报、接收结果并决定执行，Witan 的模型只审议。角色和端点配置保持模型无关，但运行时支持以现有实现为准。
 
+**协议形态：v1/v2 共存，用户通过模式切换自选。** v1 为轻量模式（辩论+拍板，不投票）；v2 为完整共识协议（投票选举+全体确认）。是否需要投票选举由用户在发起时选择，不替用户决定。
+
 原生 API/CLI 适配器与本地网关预设是不同工作。当前 OpenAI-compatible 支持自定义兼容端点，不等于已经提供网关发现或订阅中转的成套集成。v2 Spec 中旧的建议制/触发清单描述与当前产品方向的差异见其头部状态说明。
 
 ## 尚未实现的产品工作
@@ -37,5 +39,7 @@ Slice 1/2 有通过的修复回归，不能一概称“全部评审闭环”；v
 4. 阶段状态机持久化和重启恢复。
 5. HIL 交接流程，处理 Host 到不了的软件或实体环境。
 6. 网关专用适配预设；在原生路径完善后再考虑。
+7. 模型思考强度可调：`reasoning_effort` 按 participant 预设在配置里，v1/v2 都要支持。设计要点：不做归一化档位，直接透传**模型原生档位值**（如 GPT 的 xhigh），零精度损失；witan 维护模型能力目录（含各模型原生选项，参考 cc-switch 的 model capabilities 做法）；`witan models` 发现时带出各模型的原生选项，UI 上先选模型再选档位；换模型时校验档位有效性，失败告警回落；命名与协议开销参数 `effort`（轮数）区分。
+8. 实测调优：v1 轮数、讨论效果与 token 消耗的对应关系，用真实数据定默认参数（包括上面的思考强度默认值）。
 
 每项独立确认范围并先写 Spec。源码模块化属于 P4 独立议题，不能作为整理文档的附带改动。新成员可从台账中证据明确的限制项入手，由 RicLumen 决定产品优先级与架构取舍。

exec
/bin/bash -lc "rg --files -g 'AGENTS.md' -g 'ROADMAP.md' -g '*model*' -g '*reason*' -g 'docs/**'" in /home/hatch/workspace/witan
 succeeded in 0ms:
ROADMAP.md
docs/README.md
docs/reviews/status.md
docs/reviews/slice-02/round-01.md
docs/reviews/slice-01/round-01.md
docs/reviews/slice-01-02/round-02.md
docs/reviews/slice-01-02/briefs/review-brief-slice12-r2.md
docs/reviews/slice-01-02/briefs/fix-brief-slice12-r2.md
docs/reviews/repository-governance/p3/round-02.md
docs/reviews/repository-governance/p3/evidence/round-02/sticky-phase.txt
docs/reviews/repository-governance/p3/evidence/round-02/smoke.txt
docs/reviews/repository-governance/p3/evidence/round-02/regressions-before.txt
docs/reviews/repository-governance/p3/evidence/round-02/outside-cwd.txt
docs/reviews/repository-governance/p3/evidence/round-02/mutation-late-error.txt
docs/reviews/repository-governance/p3/evidence/round-02/mutation-direct-child-only.txt
docs/reviews/repository-governance/p3/evidence/round-02/full-tests.txt
docs/reviews/repository-governance/p3/evidence/round-02/clean-install.txt
docs/reviews/repository-governance/p3/evidence/round-02/checks.json
docs/reviews/repository-governance/p3/evidence/round-02/baseline-tests.txt
docs/reviews/repository-governance/p3/evidence/round-02/audit.json
docs/reviews/repository-governance/p3/briefs/WITAN_P3_R2_SMOKE_FIX_BRIEF.md
docs/reviews/repository-governance/p2/round-02.md
docs/reviews/repository-governance/p2/round-01.md
docs/reviews/consensus-v2/implementation/round-04.md
docs/reviews/consensus-v2/implementation/round-03.md
docs/reviews/consensus-v2/implementation/round-02.md
docs/reviews/consensus-v2/implementation/round-01.md
docs/reviews/consensus-v2/implementation/briefs/review-brief-v2-r4.md
docs/reviews/consensus-v2/implementation/briefs/review-brief-v2-r3.md
docs/reviews/consensus-v2/implementation/briefs/review-brief-v2-r2.md
docs/reviews/consensus-v2/implementation/briefs/review-brief-v2-impl.md
docs/reviews/consensus-v2/implementation/briefs/fix-brief-v2-r3.md
docs/reviews/consensus-v2/design/round-02.md
docs/reviews/consensus-v2/design/round-01.md
docs/reviews/README.md
docs/protocols/deliberation-v1.md
docs/protocols/consensus-v2.md
docs/guides/quickstart.md
docs/guides/providers.md
docs/guides/mcp-integration.md
docs/guides/configuration.md
docs/development/testing.md
docs/development/review-process.md
docs/development/release-process.md
docs/development/known-issues.md
docs/architecture/overview.md
docs/architecture/components.md

exec
/bin/bash -lc "rg --files -g 'AGENTS.md' -g '*.ts' -g '*.js' -g 'package.json' -g 'README.md' | head -70" in /home/hatch/workspace/witan
 succeeded in 38ms:
package.json
docs/README.md
README.md
scripts/test-mcp-client.test.ts
.review-slice12-r2.test.ts
validation/README.md
dist/version.js
dist/version.d.ts
dist/cli.js
dist/consensus/types.js
dist/consensus/types.d.ts
dist/consensus/protocol.d.ts
dist/consensus/prompts.js
dist/consensus/prompts.d.ts
dist/consensus/host.js
dist/consensus/protocol.js
dist/consensus/metering.js
dist/consensus/metering.d.ts
dist/consensus/host.d.ts
dist/consensus/embedding.js
dist/consensus/embedding.d.ts
dist/consensus/audit.js
dist/consensus/audit.d.ts
dist/mcp/server.js
dist/mcp/server.d.ts
dist/mcp/jobs.js
dist/mcp/jobs.d.ts
dist/cli.d.ts
dist/deliberation/scheduler.js
dist/deliberation/scheduler.d.ts
dist/deliberation/protocol.js
dist/deliberation/protocol.d.ts
dist/deliberation/prompts.js
dist/deliberation/prompts.d.ts
dist/deliberation/output.js
dist/deliberation/output.d.ts
dist/utils/retry.js
dist/utils/retry.d.ts
dist/utils/cancellation.js
dist/utils/cancellation.d.ts
dist/providers/types.d.ts
dist/providers/factory.js
dist/providers/factory.d.ts
dist/providers/mock.js
dist/providers/mock.d.ts
dist/providers/api/openai-compatible.js
dist/providers/api/openai-compatible.d.ts
dist/providers/api/gemini.js
dist/providers/api/gemini.d.ts
dist/providers/cli/codex.js
dist/providers/cli/codex.d.ts
dist/providers/cli/claude-code.js
dist/providers/cli/claude-code.d.ts
dist/providers/cli/base.js
dist/providers/cli/base.d.ts
dist/providers/types.js
dist/config/types.d.ts
dist/config/loader.js
dist/config/loader.d.ts
dist/config/types.js
src/version.ts
src/consensus.test.ts
src/consensus-fixes.test.ts
src/cli.ts
src/witan.test.ts
src/mcp.test.ts
src/consensus/types.ts
src/consensus/protocol.ts
src/consensus/prompts.ts
src/consensus/host.ts

exec
/bin/bash -lc 'cat ROADMAP.md docs/guides/providers.md docs/guides/configuration.md docs/protocols/deliberation-v1.md' in /home/hatch/workspace/witan
 succeeded in 0ms:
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

**协议形态：v1/v2 共存，用户通过模式切换自选。** v1 为轻量模式（辩论+拍板，不投票）；v2 为完整共识协议（投票选举+全体确认）。是否需要投票选举由用户在发起时选择，不替用户决定。

原生 API/CLI 适配器与本地网关预设是不同工作。当前 OpenAI-compatible 支持自定义兼容端点，不等于已经提供网关发现或订阅中转的成套集成。v2 Spec 中旧的建议制/触发清单描述与当前产品方向的差异见其头部状态说明。

## 尚未实现的产品工作

1. `witan models` 模型发现和多选参与者。
2. Provider preset 目录，减少手写 endpoint/key/model 配置。
3. Executor 进程运行器；现有行动交接不等于执行闭环已完成。
4. 阶段状态机持久化和重启恢复。
5. HIL 交接流程，处理 Host 到不了的软件或实体环境。
6. 网关专用适配预设；在原生路径完善后再考虑。
7. 模型思考强度可调：`reasoning_effort` 按 participant 预设在配置里，v1/v2 都要支持。设计要点：不做归一化档位，直接透传**模型原生档位值**（如 GPT 的 xhigh），零精度损失；witan 维护模型能力目录（含各模型原生选项，参考 cc-switch 的 model capabilities 做法）；`witan models` 发现时带出各模型的原生选项，UI 上先选模型再选档位；换模型时校验档位有效性，失败告警回落；命名与协议开销参数 `effort`（轮数）区分。
8. 实测调优：v1 轮数、讨论效果与 token 消耗的对应关系，用真实数据定默认参数（包括上面的思考强度默认值）。

每项独立确认范围并先写 Spec。源码模块化属于 P4 独立议题，不能作为整理文档的附带改动。新成员可从台账中证据明确的限制项入手，由 RicLumen 决定产品优先级与架构取舍。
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
---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b, Protocol v1
---

# Protocol v1：辩论与决策

本页按当前[协议实现](../../src/deliberation/protocol.ts)和[输出类型/解析器](../../src/deliberation/output.ts)整理行为。v1 冻结维护，与 [Protocol v2](consensus-v2.md)共存；产品版本和协议版本是两套编号。

## 输入与阶段

输入为非空 `topic`、`WitanConfig` 和可选调用配置。配置必须包含有效参与者、角色与 1..10 的轮数；直接内核入口也先校验。可用性解析只接纳无工具 Provider。

1. **首轮盲答**：各 deliberator 只读取题目与本次提示。
2. **后续交叉质疑**：每次重建请求，只加入上一轮其他人的成功回答，不带自己的旧答或更早历史；轮间等待当前轮全部调用返回。
3. **总结**：summarizer 提出候选行动，并校验结构。
4. **核验**：verifier 输出结构化状态、issues 与可选修正总结。
5. **决策**：decider 读取辩论、总结和完整核验信息，输出最终批准行动。

交叉质疑标签每轮、每接收方重新映射，是有限伪匿名。正文风格可能透露身份，后处理阶段还保留真实 participant ID，不能宣称强匿名。

## 降级与状态

| 情况 | 当前行为 |
| --- | --- |
| 没有可用 deliberator，或 decider 不可用 | 生成前返回 `blocked`，无批准行动 |
| summarizer 不可用 | decider 兼任，阶段中明确标记 fallback |
| verifier 不可用 | 标记 `skipped`，不伪造核验通过 |
| 单次生成失败 | 保留错误，其他调用继续；一轮至少要有一个成功非空回答 |
| 一轮全部失败 | 返回 `blocked`，保留已发生的轮次 |
| 后处理失败、跳过或解析错误 | 整体 `partial`；不能只凭进程退出码判断结果成功 |
| 所有阶段与结构检查正常 | `completed`，不代表模型观点已经由外部事实证明 |

核验结论为 `failed` 也不直接抹掉全部结果；Host 应同时阅读 `verification`、`decision`、`stages` 和行动清单。`completed` 不要求存在非空行动，不等同于 v2 的“非空最终包获得共识”。

## 输出与行动交接

原生 v1 JSON 主要字段：`topic`、`status`、`stages`、`participants`、`degraded`、`rounds`、`summaryMarkdown`、`summaryStatus`、`verification`、`decision`、`actionItems`、`parseErrors`、`callsMade` 与起止时间。

`actionItems` 只来自 decider 批准清单，行动结构为 `id/title/detail/owner/verification`，`owner` 为 `executor` 或 `user`。解析错误或核验为 `unknown` 时清空交接行动；决策请求始终包含核验 issues，不能用 corrected_summary 替代问题列表。行动交接字段本身不会执行代码。

MCP 对 v1 做[外层封装](../guides/mcp-integration.md)，字段名为 `action_items` 等；它不是原生 CLI JSON。v2 的 `action_items`、dissent 和状态结构也不同，不能把 v1 `partial` 直接转换为 v2 已确认成功。

## 配额与验证边界

v1 通过共享调度模块对实际生成请求尝试计数，失败尝试和重试也占用预算；预检模型列表不计生成次数。同账户别名需指定 `quota_group`。共享账本的寿命取决于调用上下文，独立 CLI 进程之间不共享账户状态。

验证入口：[基础协议测试](../../src/witan.test.ts)、[隐藏复核回归](../../.review-slice12-r2.test.ts)、[严格输出测试](../../src/deliberation/output-r2.test.ts)、[调度测试](../../src/deliberation/scheduler-r2.test.ts)。逐问题证据和有限支持范围见[评审台账](../reviews/status.md)。

exec
/bin/bash -lc "rg -n 'reasoning|effort|models|冻结|frozen|mode|protocol' docs/architecture docs/development/known-issues.md docs/protocols/consensus-v2.md" in /home/hatch/workspace/witan
 succeeded in 24ms:
docs/development/known-issues.md:9:- 现状：直接 `deliberate --protocol v2` 的 [runDeliberateV2](../../src/cli.ts) 只传 Provider、轮次和事件回调，没有传 scheduler；[v2 meteredCall](../../src/consensus/protocol.ts) 只在传入 scheduler 时走调度。MCP JobManager 已注入共享账本/调度器，两个入口的配额承诺不同。
docs/protocols/consensus-v2.md:11:> 本规范已有 [TypeScript 实现](../../src/consensus/protocol.ts)，与 [Protocol v1](deliberation-v1.md)共存。implemented 表示已有实现，不表示所有设计条款或历史问题已验收通过。直接 CLI/MCP 默认 v1，Host `/deliberate` 命令默认 v2；产品版本与协议版本分别命名。
docs/protocols/consensus-v2.md:45:  "protocol_version": "witan-consensus/v2",
docs/protocols/consensus-v2.md:64:### 4.2 合资格名单、quorum 与分母口径（投票前冻结）
docs/protocols/consensus-v2.md:66:- 在 Phase 2 开始前，host 冻结合资格 deliberator 名单 `E`（Phase 1 成功产出合法 proposal 者）。`W_E` = E 的总权重（默认等权，即 |E|）。
docs/protocols/consensus-v2.md:68:- **分母口径（全篇唯一）**：所有共识等级一律按**冻结的 E** 计算，不按实际响应集合 V 计算：
docs/protocols/consensus-v2.md:207:- host 把**同一份**最终行动包（含未解决风险、版本号+哈希）发给全体合资格 deliberator（冻结名单 E，不含已 excluded 者）。
docs/protocols/consensus-v2.md:217:- **分级计算（分母 = 冻结 E，R2-01）**：设 `W_E` = E 总权重（等权即 |E|），`A` = accept 权重和。判定顺序互斥：
docs/protocols/consensus-v2.md:231:- **确认后冻结**：确认完成后（任一终态），任何对行动包的实质改变 → 新版本 + 旧确认自动失效。decider 不得在确认后改写执行包。
docs/protocols/consensus-v2.md:235:    "protocol_version": "witan-consensus/v2",
docs/protocols/consensus-v2.md:340:- **协议选择显式化**：MCP `deliberate` 新增 `protocol: v1 | v2` 参数（默认 v1）；**不许**把既有的 `effort=deep` 静默重解释为 v2（会改变既有消费者的成本语义）。
docs/protocols/consensus-v2.md:352:  dedup_model: "..."       # 固定模型+revision，待定
docs/protocols/consensus-v2.md:368:- 方案：`protocol_version` 字段区分；v1 parser 保持原样；需要互操作处写**显式适配器**（`adapters/v1_to_v2.ts`），禁止"自然兼容"假设。
docs/protocols/consensus-v2.md:400:1. `dedup_model` 选型与 τ 校准：需在真实中英文样本上实验（尤其否定词、数值条件、尾部差异的误合并率）。
docs/protocols/consensus-v2.md:403:4. Phase 6 确认交互：默认异步 + `confirm_window_ms` 截止；同步等待作为 host UX 选项，不影响计票规则（已冻结）。
docs/architecture/overview.md:36:| Host `/deliberate` 命令文档 | v2 | 命令显式向 CLI 传 `--protocol` |
docs/architecture/components.md:18:| [src/deliberation/](../../src/deliberation/) | 冻结维护的 Protocol v1：轮次、总结、核验、决策与解析 | 内含共享 QuotaScheduler/QuotaLedger，被 MCP 与 v2 可选调用 |
docs/architecture/components.md:19:| [src/consensus/](../../src/consensus/) | Protocol v2 六阶段、计票、风险、确认、预算与审计 | `protocol.ts` 编排，`host.ts` 计算，`prompts.ts` 构造材料，`types.ts` 定义结构 |

codex
The roadmap correctly lists `witan models` as future work. I’m checking the proposed reasoning controls against the adapters and the frozen-v1 policy, particularly the fallback behavior and planned default changes. I also loaded the required cloud-runtime skill; its status tool is unavailable, but this review only needs local reads.
exec
/bin/bash -lc "rg -n 'reasoning|thinking|frozen|冻结|只修|bugfix|effort|\\.command\\(|protocol' src/config src/providers src/cli.ts src/mcp/server.ts README.md .claude docs/README.md docs/protocols/consensus-v2.md | head -180" in /home/hatch/workspace/witan
 succeeded in 0ms:
rg: .claude: No such file or directory (os error 2)
src/config/loader.ts:42: * Validate role assignments and protocol preconditions BEFORE any model
src/providers/factory.ts:19:/** Own resources even when a caller (including frozen v2) returns early. */
src/providers/api/openai-compatible.ts:5: * OpenAI chat-completions protocol, or local servers. Endpoint choice is the
src/config/config-r2.test.ts:6:import { deliberate } from '../deliberation/protocol.js';
src/cli.ts:11:import { deliberate } from './deliberation/protocol.js';
src/cli.ts:19:  .command('init')
src/cli.ts:34:  .command('deliberate')
src/cli.ts:39:  .option('--protocol <v>', 'deliberation protocol: v1|v2 (default v1)')
src/cli.ts:52:    const protocol = opts.protocol ?? 'v1';
src/cli.ts:53:    if (protocol !== 'v1' && protocol !== 'v2') {
src/cli.ts:54:      throw new Error(`--protocol must be v1|v2, got "${opts.protocol}"`);
src/cli.ts:58:    if (protocol === 'v2') {
src/cli.ts:104:  .command('doctor')
src/cli.ts:124:  .command('mcp')
src/cli.ts:165:  const { deliberateV2 } = await import('./consensus/protocol.js');
src/cli.ts:167:  console.log(`Deliberating (protocol v2): ${topic}`);
src/cli.ts:209:      `# Deliberation (protocol v2): ${result.topic}`,
src/providers/cli/cli-r2.test.ts:8:import { deliberate } from '../../deliberation/protocol.js';
README.md:13:| Protocol v1 | 已实现盲答、交叉质疑、总结、核验、决策；冻结维护；completed/partial/blocked 三态 |
README.md:33:node dist/cli.js deliberate "你的问题" --protocol v1 -c "$HOME/.witan/config.yaml"
README.md:34:node dist/cli.js deliberate "你的问题" --protocol v2 -c "$HOME/.witan/config.yaml"
README.md:53:- [Protocol v1](docs/protocols/deliberation-v1.md) / [Protocol v2](docs/protocols/consensus-v2.md)：行为、状态与已知限制。
docs/protocols/consensus-v2.md:11:> 本规范已有 [TypeScript 实现](../../src/consensus/protocol.ts)，与 [Protocol v1](deliberation-v1.md)共存。implemented 表示已有实现，不表示所有设计条款或历史问题已验收通过。直接 CLI/MCP 默认 v1，Host `/deliberate` 命令默认 v2；产品版本与协议版本分别命名。
docs/protocols/consensus-v2.md:45:  "protocol_version": "witan-consensus/v2",
docs/protocols/consensus-v2.md:64:### 4.2 合资格名单、quorum 与分母口径（投票前冻结）
docs/protocols/consensus-v2.md:66:- 在 Phase 2 开始前，host 冻结合资格 deliberator 名单 `E`（Phase 1 成功产出合法 proposal 者）。`W_E` = E 的总权重（默认等权，即 |E|）。
docs/protocols/consensus-v2.md:68:- **分母口径（全篇唯一）**：所有共识等级一律按**冻结的 E** 计算，不按实际响应集合 V 计算：
docs/protocols/consensus-v2.md:207:- host 把**同一份**最终行动包（含未解决风险、版本号+哈希）发给全体合资格 deliberator（冻结名单 E，不含已 excluded 者）。
docs/protocols/consensus-v2.md:217:- **分级计算（分母 = 冻结 E，R2-01）**：设 `W_E` = E 总权重（等权即 |E|），`A` = accept 权重和。判定顺序互斥：
docs/protocols/consensus-v2.md:231:- **确认后冻结**：确认完成后（任一终态），任何对行动包的实质改变 → 新版本 + 旧确认自动失效。decider 不得在确认后改写执行包。
docs/protocols/consensus-v2.md:235:    "protocol_version": "witan-consensus/v2",
docs/protocols/consensus-v2.md:340:- **协议选择显式化**：MCP `deliberate` 新增 `protocol: v1 | v2` 参数（默认 v1）；**不许**把既有的 `effort=deep` 静默重解释为 v2（会改变既有消费者的成本语义）。
docs/protocols/consensus-v2.md:368:- 方案：`protocol_version` 字段区分；v1 parser 保持原样；需要互操作处写**显式适配器**（`adapters/v1_to_v2.ts`），禁止"自然兼容"假设。
docs/protocols/consensus-v2.md:403:4. Phase 6 确认交互：默认异步 + `confirm_window_ms` 截止；同步等待作为 host UX 选项，不影响计票规则（已冻结）。
docs/README.md:10:| 协议 | [Protocol v1](protocols/deliberation-v1.md)、[Protocol v2](protocols/consensus-v2.md) |
src/mcp/server.ts:133:          protocolVersion: PROTOCOL_VERSION,

exec
/bin/bash -lc 'cat src/providers/types.ts src/providers/api/openai-compatible.ts src/providers/api/gemini.ts src/config/types.ts' in /home/hatch/workspace/witan
 succeeded in 0ms:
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

exec
/bin/bash -lc "rg -n '冻结|frozen|只修|不再|bug.fix' --glob '*.md' --glob '"'!node_modules/**'"' --glob '"'!dist/**'"' | head -70; git status --short; nl -ba ROADMAP.md | tail -25" in /home/hatch/workspace/witan
 succeeded in 36ms:
ROADMAP.md:9:| Protocol v1 | 盲答、交叉质疑、总结、核验、决策；冻结维护 |
CONTRIBUTING.md:60:- v1 是 src/deliberation 的冻结协议，v2 位于 src/consensus；修改一侧不顺便改另一侧。
scratch/pr6-review.md:14:You are reviewing GitHub PR #6 in the witan repo (docs-only change to ROADMAP.md, branch docs/protocol-mode-decision vs base release/v0.4). Run 'git diff release/v0.4...HEAD' to see the change. Context: the additions record three product decisions: (1) protocol v1/v2 coexist, user picks via mode switch; (2) reasoning_effort tunable per participant with native-value passthrough and a model capabilities catalog; (3) empirical tuning of v1 rounds vs quality vs token cost. Review for: (1) internal consistency with the rest of ROADMAP.md and docs/ (check claims against the actual repo state, e.g. what witan models / reasoning support exists today), (2) wording that overpromises or contradicts the frozen-v1 policy, (3) anything in the decisions that is underspecified to the point of being misleading. Output prioritized findings (P1/P2/P3) with concrete fixes, terse. Do not modify any files.
scratch/pr6-review.md:244:| Protocol v1 | 盲答、交叉质疑、总结、核验、决策；冻结维护 |
scratch/pr6-review.md:398:本页按当前[协议实现](../../src/deliberation/protocol.ts)和[输出类型/解析器](../../src/deliberation/output.ts)整理行为。v1 冻结维护，与 [Protocol v2](consensus-v2.md)共存；产品版本和协议版本是两套编号。
scratch/pr6-review.md:441:/bin/bash -lc "rg -n 'reasoning|effort|models|冻结|frozen|mode|protocol' docs/architecture docs/development/known-issues.md docs/protocols/consensus-v2.md" in /home/hatch/workspace/witan
scratch/pr6-review.md:446:docs/protocols/consensus-v2.md:64:### 4.2 合资格名单、quorum 与分母口径（投票前冻结）
scratch/pr6-review.md:447:docs/protocols/consensus-v2.md:66:- 在 Phase 2 开始前，host 冻结合资格 deliberator 名单 `E`（Phase 1 成功产出合法 proposal 者）。`W_E` = E 的总权重（默认等权，即 |E|）。
scratch/pr6-review.md:448:docs/protocols/consensus-v2.md:68:- **分母口径（全篇唯一）**：所有共识等级一律按**冻结的 E** 计算，不按实际响应集合 V 计算：
scratch/pr6-review.md:449:docs/protocols/consensus-v2.md:207:- host 把**同一份**最终行动包（含未解决风险、版本号+哈希）发给全体合资格 deliberator（冻结名单 E，不含已 excluded 者）。
scratch/pr6-review.md:450:docs/protocols/consensus-v2.md:217:- **分级计算（分母 = 冻结 E，R2-01）**：设 `W_E` = E 总权重（等权即 |E|），`A` = accept 权重和。判定顺序互斥：
scratch/pr6-review.md:451:docs/protocols/consensus-v2.md:231:- **确认后冻结**：确认完成后（任一终态），任何对行动包的实质改变 → 新版本 + 旧确认自动失效。decider 不得在确认后改写执行包。
scratch/pr6-review.md:457:docs/protocols/consensus-v2.md:403:4. Phase 6 确认交互：默认异步 + `confirm_window_ms` 截止；同步等待作为 host UX 选项，不影响计票规则（已冻结）。
scratch/pr6-review.md:459:docs/architecture/components.md:18:| [src/deliberation/](../../src/deliberation/) | 冻结维护的 Protocol v1：轮次、总结、核验、决策与解析 | 内含共享 QuotaScheduler/QuotaLedger，被 MCP 与 v2 可选调用 |
scratch/pr6-review.md:463:The roadmap correctly lists `witan models` as future work. I’m checking the proposed reasoning controls against the adapters and the frozen-v1 policy, particularly the fallback behavior and planned default changes. I also loaded the required cloud-runtime skill; its status tool is unavailable, but this review only needs local reads.
scratch/pr6-review.md:465:/bin/bash -lc "rg -n 'reasoning|thinking|frozen|冻结|只修|bugfix|effort|\\.command\\(|protocol' src/config src/providers src/cli.ts src/mcp/server.ts README.md .claude docs/README.md docs/protocols/consensus-v2.md | head -180" in /home/hatch/workspace/witan
scratch/pr6-review.md:469:src/providers/factory.ts:19:/** Own resources even when a caller (including frozen v2) returns early. */
scratch/pr6-review.md:486:README.md:13:| Protocol v1 | 已实现盲答、交叉质疑、总结、核验、决策；冻结维护；completed/partial/blocked 三态 |
scratch/pr6-review.md:492:docs/protocols/consensus-v2.md:64:### 4.2 合资格名单、quorum 与分母口径（投票前冻结）
scratch/pr6-review.md:493:docs/protocols/consensus-v2.md:66:- 在 Phase 2 开始前，host 冻结合资格 deliberator 名单 `E`（Phase 1 成功产出合法 proposal 者）。`W_E` = E 的总权重（默认等权，即 |E|）。
scratch/pr6-review.md:494:docs/protocols/consensus-v2.md:68:- **分母口径（全篇唯一）**：所有共识等级一律按**冻结的 E** 计算，不按实际响应集合 V 计算：
scratch/pr6-review.md:495:docs/protocols/consensus-v2.md:207:- host 把**同一份**最终行动包（含未解决风险、版本号+哈希）发给全体合资格 deliberator（冻结名单 E，不含已 excluded 者）。
scratch/pr6-review.md:496:docs/protocols/consensus-v2.md:217:- **分级计算（分母 = 冻结 E，R2-01）**：设 `W_E` = E 总权重（等权即 |E|），`A` = accept 权重和。判定顺序互斥：
scratch/pr6-review.md:497:docs/protocols/consensus-v2.md:231:- **确认后冻结**：确认完成后（任一终态），任何对行动包的实质改变 → 新版本 + 旧确认自动失效。decider 不得在确认后改写执行包。
scratch/pr6-review.md:501:docs/protocols/consensus-v2.md:403:4. Phase 6 确认交互：默认异步 + `confirm_window_ms` 截止；同步等待作为 host UX 选项，不影响计票规则（已冻结）。
README.md:13:| Protocol v1 | 已实现盲答、交叉质疑、总结、核验、决策；冻结维护；completed/partial/blocked 三态 |
scratch/spec-review.md:241:| Protocol v1 | 盲答、交叉质疑、总结、核验、决策；冻结维护 |
scratch/spec-review.md:446:/** Own resources even when a caller (including frozen v2) returns early. */
docs/protocols/deliberation-v1.md:11:本页按当前[协议实现](../../src/deliberation/protocol.ts)和[输出类型/解析器](../../src/deliberation/output.ts)整理行为。v1 冻结维护，与 [Protocol v2](consensus-v2.md)共存；产品版本和协议版本是两套编号。
docs/protocols/consensus-v2.md:64:### 4.2 合资格名单、quorum 与分母口径（投票前冻结）
docs/protocols/consensus-v2.md:66:- 在 Phase 2 开始前，host 冻结合资格 deliberator 名单 `E`（Phase 1 成功产出合法 proposal 者）。`W_E` = E 的总权重（默认等权，即 |E|）。
docs/protocols/consensus-v2.md:68:- **分母口径（全篇唯一）**：所有共识等级一律按**冻结的 E** 计算，不按实际响应集合 V 计算：
docs/protocols/consensus-v2.md:73:- 后续阶段再有人失败：记入 `failed_phases`，**不追溯删除** E 名单、不删除其已有合法票、不缩小分母。`quorum_min` 配置即上述公式中的下限常数（默认 2），正文不再使用其他硬编码常量。
docs/protocols/consensus-v2.md:207:- host 把**同一份**最终行动包（含未解决风险、版本号+哈希）发给全体合资格 deliberator（冻结名单 E，不含已 excluded 者）。
docs/protocols/consensus-v2.md:217:- **分级计算（分母 = 冻结 E，R2-01）**：设 `W_E` = E 总权重（等权即 |E|），`A` = accept 权重和。判定顺序互斥：
docs/protocols/consensus-v2.md:231:- **确认后冻结**：确认完成后（任一终态），任何对行动包的实质改变 → 新版本 + 旧确认自动失效。decider 不得在确认后改写执行包。
docs/protocols/consensus-v2.md:403:4. Phase 6 确认交互：默认异步 + `confirm_window_ms` 截止；同步等待作为 host UX 选项，不影响计票规则（已冻结）。
docs/reviews/slice-01/round-01.md:91:`actionItems` 在 summarizer 完成后立即从 `summaryText` 提取；verifier 和 decider 的输出都不再修改它。decider 虽被要求确认「生效的行动项」，最终接口和 CLI 展示的仍然是总结草稿里的列表。
docs/reviews/slice-01-02/round-02.md:28:| R03 | **通过**：预检成功后抛 429、单个参与者中途失败及三个后处理角色分别失败，均保留轮次并返回 partial/blocked，慢同行会被等待，不再因首个拒绝而失管。 |
docs/reviews/slice-01-02/round-02.md:32:| R07 | **通过**：总结提出删除数据、核验反对、决策明确拒绝时，最终 actionItems 为空且不再取总结草稿。 |
docs/reviews/slice-01-02/round-02.md:38:| R13 | **通过**：无默认文件、有显式文件及环境变量缺失三条路径均实际验证，分别展开为变量值或空串，不再保留字面量占位符。 |
docs/reviews/slice-01-02/round-02.md:39:| R14 | **通过**：显式不存在的配置路径在 loader 和实际 CLI 均立即报错，不再回退到默认参与者。 |
docs/reviews/slice-01-02/briefs/fix-brief-slice12-r2.md:14:  在上面改，改完 push。不要动 `main`，不要动 `src/consensus/`（v2 已冻结）。
docs/architecture/components.md:18:| [src/deliberation/](../../src/deliberation/) | 冻结维护的 Protocol v1：轮次、总结、核验、决策与解析 | 内含共享 QuotaScheduler/QuotaLedger，被 MCP 与 v2 可选调用 |
docs/reviews/consensus-v2/implementation/round-04.md:12:| R-08 | **通过**：修正稿删除或改变 a-02 后旧 handling 失效，关联 ghost-action 的新处理被拒且 blocker 保持 open，`linked_actions=[123]`、对象及混合非法元素均整项拒绝，不再静默归一化后关闭风险。 |
docs/reviews/consensus-v2/implementation/round-01.md:138:- **问题**：audit 主要保存 call/阶段字符串，没有配置快照、匿名映射、原始输出、有效票面、成员/角色映射、风险转换证据或 usage。确认代码虽注释了四元组，实际没有保存逐票 `(run_id, round, material_hash, voter_id, vote)`；最终只验证 `A === accepts.length`。迟到响应被 Promise.race 丢弃，没有迟到审计，late_votes 永远为 0。chain_head 只是整个字符串数组的一次哈希，没有实现事件链。多数 blocked 分支还通过 finish 默认把已冻结 participants 输出为 `[]`。
docs/reviews/consensus-v2/implementation/round-01.md:139:- **协议依据**：§5 Phase 6 要求保存确认记录，迟到/重复/旧票只入审计；§12 要求无需重新调用模型即可重放计分/分级/合并，host 计算规范事件链；§4.2 冻结 E 不因后续失败消失。
docs/reviews/consensus-v2/implementation/round-01.md:194:**否，尚未达到可合并进 `release/v0.3` 的质量：计票纯函数基本守住冻结 E、等权及 A=0 禁授级，但预算、独立审查、风险关闭、异议证据、最终包绑定和 MCP 结果契约仍存在必须修复的协议级缺口。**
docs/reviews/consensus-v2/implementation/briefs/review-brief-v2-r4.md:16:- **R-10**：`{"verdict":"pass","blocking_unresolved":["r-ghost"],"new_risks":[]}` 在三个审查入口是否都被判无效？非法引用是否不再产生 mitigated / peer_review=ok？
docs/reviews/consensus-v2/implementation/briefs/review-brief-v2-r4.md:17:- **R-11**：无 risk_refs 的全局 blocker（如共用数据库宕机）是否不再被自动 rejected？`risk_accept_authority=decider` 时唯一方向 blocker 的书面接受路径是否可达（含 M=1）？
docs/reviews/consensus-v2/implementation/briefs/review-brief-v2-r3.md:11:   对照第二轮报告中每项的"复现"步骤，判断修复后该复现是否不再成立。
docs/reviews/consensus-v2/implementation/briefs/review-brief-v2-r2.md:15:   对照第一轮报告中的"复现"步骤，判断修复后该复现是否不再成立。
docs/reviews/consensus-v2/implementation/briefs/review-brief-v2-impl.md:17:   - 冻结 E 分母（quorum/分级计算的分母口径）
docs/reviews/consensus-v2/implementation/round-03.md:14:| R-06 | **通过**：Phase 4 出局的合并方向按方向合计计票，A/B 各 1 票能以 2 票进入受保护异议集合，不再按成员最大值 1 票遗漏。 |
docs/reviews/consensus-v2/implementation/round-03.md:18:| R-13 | **通过**：候补实际走独立 substitute 类，两层上限均覆盖 `(2−1)×2×R×Mworst`，三方向的正常审查不再被候补挤占。 |
docs/reviews/consensus-v2/implementation/round-03.md:19:| R-17 | **通过**：补位结束后统一构建方向，成员/映射/作者集合一致；新增灰区对保守 uncertain，不再触发第二批调用超额。 |
docs/reviews/consensus-v2/implementation/round-03.md:38:已关闭：第一次提交 `linked_actions:["ghost-action"]` 不再写入 handling，blocker 保持 open；Phase 4 初审、修正复核、Phase 6 修订复核均能读到 handling、关联行动及草案哈希，合法 Phase 6 修订可完成重确认。
docs/reviews/consensus-v2/implementation/round-03.md:71:- R-08 的 Phase 6 正常修订复核确实收到新 handling、关联行动正文和草案版本，实际执行 6 张确认票（3 人 × 2 轮）后 completed；其未通过结论针对上述无效旧证据残留，不再重复报告“Phase 6 漏 handling”。
docs/reviews/consensus-v2/implementation/round-02.md:23:| R-11 | **未通过（P1）**：无关来源风险不再污染整场，但 host 仅凭来源未入选就拒绝风险，连最终行动显式引用的共享 blocker 也会被关闭。 |
docs/reviews/consensus-v2/implementation/round-02.md:27:| R-15 | **通过**：确认新增 major/minor 先进入独立台账并作为附注保留，不再改写正在计票的快照或制造末尾哈希不一致。 |
docs/reviews/consensus-v2/implementation/round-02.md:32:| R-20 | **通过**：Job 保存原生 resultV2，jobToResult 返回带协议判别的完整 v2_result，deadlock、等级、哈希、确认和审计不再被 v1 适配吞掉。 |
docs/reviews/consensus-v2/implementation/round-02.md:33:| R-21 | **通过**：A=0 或无独立支持时直接 deadlock/undecidable，不再请求无意义授权或误报 quorum 失败。 |
docs/reviews/consensus-v2/implementation/round-02.md:34:| R-22 | **未通过（P2）**：未评价者不再充当最低分，但合并方向的 critic 排序改取成员最低分，违反该方向取成员最高分的统一口径。 |
docs/reviews/consensus-v2/implementation/round-02.md:122:建议：定义一份深复制/冻结的规范 FinalPackageSnapshot，从其同一序列化内容计算哈希并生成完整去标识确认材料，包含行动引用和相关风险处理/拒绝证据；终态从已确认快照导出行动并核对，保存完整快照供消费者重算哈希。
docs/reviews/consensus-v2/implementation/round-02.md:149:建议：record 时深复制并冻结规范事件数据，snapshot 与运行态解引用；保存可重放的完整去标识输入/原始输出、校验、角色、证据、包快照和逐尝试 usage，并在终态重算聚合/核验内容哈希；给迟到响应提供可持续查询的独立 run 审计存储，绑定原 round/hash，追加审计时保持已发布计票结果冻结。
docs/reviews/consensus-v2/design/round-01.md:67:1. 在投票前冻结合资格名单及法定参与门槛 `quorum`；后续失败不得通过缩小基数来提高共识等级。对单模型降级明确标为单模型结果，不能无提示获得多模型共识标签。
docs/reviews/consensus-v2/design/round-01.md:259:| 最终统一确认（本报告建议） | `O(NF*)` 输入 | F* 为唯一胜选行动包；不再把所有候选发给每人 |
docs/reviews/consensus-v2/design/round-01.md:407:建议先冻结 **最终确认与分级 → 投票及合并 → 风险、角色和失败状态 → schema 与预算** 这四组契约，再进入 prompt 调整和 embedding 阈值实验。
docs/reviews/consensus-v2/design/round-02.md:10:**结论：暂不通过实现前的协议复核。16 项中，通过 4 项、部分通过 12 项、未通过 0 项；其中 11 项 P1 均有实质修复，但尚未达到关闭条件。** 主要剩余问题是：冻结名单与支持率分母相互矛盾，最终确认缺少完整的授权和回退迁移，风险在最后一轮仍可能失去处理入口，候选补位和平票失败又突破了成本模型的假设。“部分通过”表示修复方向有效，但仍有必须补齐的 P1 契约，不代表可以带着缺口进入实现。
docs/reviews/consensus-v2/design/round-02.md:12:以下先逐项判定，再按共同根因给出 R2-01～R2-10，避免把同一个问题重复列成多个缺陷。已关闭的部分不再作为问题展开。P1/P2 沿用第一轮的优先级，与设计稿 §2 的原则编号无关。
?? scratch/
    21	- **L2 / CV2-I-R19**：审计事件可变、重放材料与迟到事件证据不完整，不能宣称完整可重放或不可篡改。
    22	- **v2 其余限制**：R-03、R-05、R-07、R-14、R-16 仍在历史已知限制范围；R-24 在共享重试修复后缺少完整针对性再验收，标记 needs-verification。各条原严重度、最近复核与范围见[台账](docs/reviews/status.md)。
    23	- **入口配额差异**：MCP v1/v2 有共享账本，直接 CLI v2 未注入调度器，不能承诺所有入口都执行 RPM/RPD；已单独登记 [CLI-V2-SCHEDULER](docs/development/known-issues.md)，P3 不修复。
    24	- **P3 验收边界**：本地干净 npm ci 与回归通过；[CI](.github/workflows/ci.yml)需推送后取得实际 Run 结果，未设置分支保护，未执行正式发布。证据见[验证记录](validation/README.md)。
    25	
    26	## 已锁定的产品方向
    27	
    28	由用户通过 `/deliberate` 等显式命令召集；Witan 不静默自动开会。用户在 Host 中交互，Host 提供简报、接收结果并决定执行，Witan 的模型只审议。角色和端点配置保持模型无关，但运行时支持以现有实现为准。
    29	
    30	**协议形态：v1/v2 共存，用户通过模式切换自选。** v1 为轻量模式（辩论+拍板，不投票）；v2 为完整共识协议（投票选举+全体确认）。是否需要投票选举由用户在发起时选择，不替用户决定。
    31	
    32	原生 API/CLI 适配器与本地网关预设是不同工作。当前 OpenAI-compatible 支持自定义兼容端点，不等于已经提供网关发现或订阅中转的成套集成。v2 Spec 中旧的建议制/触发清单描述与当前产品方向的差异见其头部状态说明。
    33	
    34	## 尚未实现的产品工作
    35	
    36	1. `witan models` 模型发现和多选参与者。
    37	2. Provider preset 目录，减少手写 endpoint/key/model 配置。
    38	3. Executor 进程运行器；现有行动交接不等于执行闭环已完成。
    39	4. 阶段状态机持久化和重启恢复。
    40	5. HIL 交接流程，处理 Host 到不了的软件或实体环境。
    41	6. 网关专用适配预设；在原生路径完善后再考虑。
    42	7. 模型思考强度可调：`reasoning_effort` 按 participant 预设在配置里，v1/v2 都要支持。设计要点：不做归一化档位，直接透传**模型原生档位值**（如 GPT 的 xhigh），零精度损失；witan 维护模型能力目录（含各模型原生选项，参考 cc-switch 的 model capabilities 做法）；`witan models` 发现时带出各模型的原生选项，UI 上先选模型再选档位；换模型时校验档位有效性，失败告警回落；命名与协议开销参数 `effort`（轮数）区分。
    43	8. 实测调优：v1 轮数、讨论效果与 token 消耗的对应关系，用真实数据定默认参数（包括上面的思考强度默认值）。
    44	
    45	每项独立确认范围并先写 Spec。源码模块化属于 P4 独立议题，不能作为整理文档的附带改动。新成员可从台账中证据明确的限制项入手，由 RicLumen 决定产品优先级与架构取舍。

codex
- **P2 — Clarify the frozen-v1 boundary** ([ROADMAP.md:43](/home/hatch/workspace/witan/ROADMAP.md:43)). Items 7–8 promise new v1 controls and default tuning while the roadmap and v1 spec call v1 frozen. Shared provider configuration needn’t change the protocol, but changing round defaults changes existing cost/behavior. **Fix:** explicitly preserve v1 stages, outputs, and existing defaults; treat experiments as recommendations until a separately approved compatibility change.

- **P2 — Scope the “zero-loss” capability promise** ([ROADMAP.md:42](/home/hatch/workspace/witan/ROADMAP.md:42)). Native options are promised for “each model,” although arbitrary compatible endpoints are supported and enumeration does not establish generation capabilities. Today neither participant configuration nor API adapters implement reasoning controls; `witan models` is also absent, correctly listed as future work. **Fix:** promise unchanged values only for verified model/transport combinations; label unknown capabilities explicitly and distinguish catalog metadata from endpoint discovery.

- **P2 — Define what invalid settings fall back to** ([ROADMAP.md:42](/home/hatch/workspace/witan/ROADMAP.md:42)). “失败告警回落” leaves the effective setting—and therefore cost and behavior—undefined, undermining the adjacent native-value guarantee. **Fix:** specify rejection or an explicit fallback policy, such as omitting the parameter and using the provider default; report requested versus effective settings, and distinguish unsupported values from unknown capabilities.

No P1 findings. No files modified.
tokens used
25,457
- **P2 — Clarify the frozen-v1 boundary** ([ROADMAP.md:43](/home/hatch/workspace/witan/ROADMAP.md:43)). Items 7–8 promise new v1 controls and default tuning while the roadmap and v1 spec call v1 frozen. Shared provider configuration needn’t change the protocol, but changing round defaults changes existing cost/behavior. **Fix:** explicitly preserve v1 stages, outputs, and existing defaults; treat experiments as recommendations until a separately approved compatibility change.

- **P2 — Scope the “zero-loss” capability promise** ([ROADMAP.md:42](/home/hatch/workspace/witan/ROADMAP.md:42)). Native options are promised for “each model,” although arbitrary compatible endpoints are supported and enumeration does not establish generation capabilities. Today neither participant configuration nor API adapters implement reasoning controls; `witan models` is also absent, correctly listed as future work. **Fix:** promise unchanged values only for verified model/transport combinations; label unknown capabilities explicitly and distinguish catalog metadata from endpoint discovery.

- **P2 — Define what invalid settings fall back to** ([ROADMAP.md:42](/home/hatch/workspace/witan/ROADMAP.md:42)). “失败告警回落” leaves the effective setting—and therefore cost and behavior—undefined, undermining the adjacent native-value guarantee. **Fix:** specify rejection or an explicit fallback policy, such as omitting the parameter and using the provider default; report requested versus effective settings, and distinguish unsupported values from unknown capabilities.

No P1 findings. No files modified.
