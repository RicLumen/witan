# Witan 路线图

> 核对日期：2026-10-31；P3 基于 main f7e9d57 为历史基线。产品版本以 package.json 为单一来源，发布里程碑见 CHANGELOG 的发布记录。当前集成分支仍是 `dev`。v0.7.0 已正式发布（2026-10-31；签注 Tag `v0.7.0` 指向 main `4ed5bef`）。`main` 与 `dev` 已启用仓库规则集 `Witan-rules`（必须经 PR、禁止 force-push 与删除分支）。本文是规划，不是交付承诺。

## 已实现与有限支持

| 范围 | 当前状态 |
| --- | --- |
| Protocol v1 | 盲答、交叉质疑、总结、核验、决策；与 v2 共存，继续维护 |
| Protocol v2 | 六阶段共识、风险与确认包；仍有[逐项限制](docs/reviews/status.md) |
| CLI/MCP | CLI 开发入口和 stdio 异步 job 已实现；终态 job / handoff / quota 持久化与重启恢复已实现（`docs/architecture/persistence.md`）。另有 `witan tune` 与 `witan auth` |
| 状态持久化 | 终态 job、handoff 事件日志、quota 账本落盘与重启恢复（PR #15）。运行中 job 不作为 running 恢复；阶段边界断点与 `resume_deliberation` 已实现（PR #44–#46） |
| Provider | openai-compatible、gemini-api、gateway、mock 以无工具声明进入审议；claude-code 仅在 `restricted_read` 且证据匹配时准入；codex-cli 不能准入；不支持原生 anthropic-api/gemini-cli |
| 文档治理 | P1/P2 已分别通过 PR #1/#2 合并，架构、指南、历史索引与台账已建立 |
| 安装与发布治理 | P3 已补齐锁文件、统一版本、提供可移植 mock smoke、CI 配置及发布流程；远端 CI 已在 PR 与各分支推送多次运行通过，独立 Review 按 PR 执行。`main` 与 `dev` 已启用规则集 `Witan-rules`（必须经 PR、禁止 force-push 与删除分支；required status checks 的检查上下文列表为空，CI 作业 `verify` 尚未列为必需检查）。v0.4.0（2026-10-23）、v0.5.0（2026-10-23）、v0.6.0（2026-10-24）、v0.7.0（2026-10-31）已按[发布流程](docs/development/release-process.md)正式发布 |

Slice 1/2 有通过的修复回归，不能一概称“全部评审闭环”；v2 R4 只针对四个指定问题通过。真实模型 E2E 的 partial 记录仍保留，见[验证记录](validation/README.md)。

## 已知限制与工程阻塞

- **L1 / CV2-I-R01**：实际 token/usage、输出硬上限和尝试级预算仍有缺口；字符估算不是账单硬上界。
- **L2 / CV2-I-R19**：审计事件可变、重放材料与迟到事件证据不完整，不能宣称完整可重放或不可篡改。
- **v2 其余限制**：R-03、R-05、R-07、R-14、R-16 仍在历史已知限制范围；R-24 在共享重试修复后缺少完整针对性再验收，标记 needs-verification。各条原严重度、最近复核与范围见[台账](docs/reviews/status.md)。
- **入口配额差异（已修复，PR #13）**：原问题为直接 CLI v2 未注入调度器、两入口配额承诺不同（登记 [CLI-V2-SCHEDULER](docs/development/known-issues.md)）。现 v2 引擎自带默认 QuotaScheduler（PR #13），CLI 亦接入与 MCP 共享的持久 quota 账本（PR #15），两入口配额语义一致，该登记已关闭。尝试级 token 精确计量仍为独立延期项（见 L1），不随本条关闭。
- **P3 验收边界（历史状态）**：P3 当时为本地干净 npm ci 与回归通过、[CI](.github/workflows/ci.yml)尚待推送取得实际 Run 结果。此后 CI 已在远端多次运行通过。`main` 与 `dev` 现已启用仓库规则集 `Witan-rules`（核对于 2026-10-31：必须经 PR、禁止 force-push 与删除分支）。该规则集包含 required status checks，但检查上下文列表为空，因此 CI 作业 `verify` 目前不是合并必需检查。v0.4.0、v0.5.0、v0.6.0、v0.7.0 已正式发布（v0.7.0 的 Tag 指向 main `4ed5bef`）。当时候选的验收回执（候选 SHA 与对应 CI Run）见 PR #20 发版评审记录；历史证据见[验证记录](validation/README.md)。

## 已锁定的产品方向

由用户通过 `/deliberate` 等显式命令召集；Witan 不静默自动开会。用户在 Host 中交互，Host 提供简报、接收结果并决定执行，Witan 的模型只审议。角色和端点配置保持模型无关，但运行时支持以现有实现为准。

**协议形态：v1/v2 共存，用户通过模式切换自选。** v1 为轻量模式（辩论+拍板，不投票）；v2 为完整共识协议（投票选举+全体确认）。是否需要投票选举由用户在发起时选择，不替用户决定。

原生 API/CLI 适配器与本地网关预设是不同工作。当前 OpenAI-compatible 支持自定义兼容端点，不等于已经提供网关发现或订阅中转的成套集成。v2 Spec 中旧的建议制/触发清单描述与当前产品方向的差异见其头部状态说明。

## 已实现的产品工作（PR #6–#12）

1. `witan models` 模型发现和多选参与者（PR #8，[使用指南](docs/guides/witan-models.md)）。
2. ~~Provider preset 目录，减少手写 endpoint/key/model 配置。~~ ✅ 已实现（PR #10，spec 见 [provider-presets](docs/guides/provider-presets.md)）。
3. ~~**Host 行动交接与执行回执协议**~~ ✅ 已实现（PR #12）：决策包交接与 host 逐项处置/回执对账（[协议](docs/protocols/handoff-receipts.md)）。Witan 不执行；进程执行若未来需要，作为独立 opt-in 扩展另行立项。

## 尚未实现的产品工作

4. ~~审议进行中的阶段状态机断点续跑~~ ✅ 已实现。终态 job / handoff / quota 的持久化见上表。切片 1–3 均已合并（PR #44、#45、#46：`resume_deliberation`、checkpointed 视图、暂停语义、v2 pending）。spec 见 [checkpoint-resume](docs/protocols/checkpoint-resume.md)。CLI 仍无 `witan resume`。
5. ~~HIL 交接流程，处理 Host 到不了的软件或实体环境。~~ ✅ 已实现（随 v0.5.0 发布；spec 见 [hil-handoff](docs/protocols/hil-handoff.md)，指南见 [handoff-and-hil](docs/guides/handoff-and-hil.md)）。
6. 网关专用适配：magpie 本地预设（S2）与 `gateway` transport / 原生认证（S3）已有代码，见下方 S0–S4。cc-switch 式聚合端点以及「生产接入已就绪」仍未锁定。统一 API spec 仍为 draft；可证伪的锁定条件见 [生产就绪验收](docs/protocols/unified-api-access.md#uaa-lock-criteria)。Codex 官方 Responses（`openai-responses`、`codex-responses` 预设、Sign in with ChatGPT）已有代码；Gemini `generateContent` 仍未实现。草案见 [native-official-login](docs/protocols/native-official-login.md)，状态仍是 draft，不是生产批准。
7. ~~模型思考强度可调：`reasoning_effort` 按 participant 预设在配置里，v1/v2 都要支持（属 provider 层配置，不改变 v1 的协议阶段与输出）。设计要点：不做归一化档位，直接透传**模型原生档位值**（如 GPT 的 xhigh）——此承诺仅限能力目录中已核实的模型/transport 组合；目录外或未核实的标为 unknown，不假装支持。witan 维护模型能力目录（含各模型原生选项，参考 cc-switch 的 model capabilities 做法；目录元数据与端点实时发现分开标注）；`witan models` 发现时带出各模型的原生选项，UI 上先选模型再选档位；换模型时校验档位有效性，无效则不发送该参数（回落 provider 默认）并报告请求值与实际生效值；命名与协议开销参数 `effort`（轮数）区分。~~ ✅ 已实现（spec PR #32；三切片 PR #33/#34/#35；随 v0.6.0 正式发布（2026-10-24）；spec 见 [reasoning-effort-runtime](docs/protocols/reasoning-effort-runtime.md)）。
8. 实测调优：v1 轮数、讨论效果与 token 消耗的对应关系，用真实数据产出**建议**默认参数（包括思考强度默认值）；v1 现有默认值保持不变，修改默认值需另行走兼容性决策。切片 1（spec + harness + 初始任务集）与切片 2（`witan tune`）已合并（PR #47、#48；spec 仍为 draft，指南见 [empirical-tuning](docs/guides/empirical-tuning.md)）。真实模型试点的规模仍待负责人决定，默认值尚未按实测改写。

## 统一 API 接入（S0–S4）

契约在 [unified-api-access](docs/protocols/unified-api-access.md)，状态仍为 draft。锁定条件是该文的 [生产就绪验收](docs/protocols/unified-api-access.md#uaa-lock-criteria)（回执来源三种标注、传输判定的 `source`、v2 CLI/MCP 回执投影已满足；UAA-L08 已满足：加载器拒绝 `pool_state: verified`，不把它当成归属已核验。magpie 预设已与 gateway 连接汇合，UAA-L11。非 chat 生成经 owner 定为范围外，仅 chat。UAA-L17 已满足：方向 C 映射表已写入 spec，magpie 网关连接与原生官方订阅登录各一张，判定只使用满足 / 不满足 / 未知；这不是生产批准。UAA-L18 已满足：连接带上 quota_pool、capability、visibility，restricted_read 的代理与目录拆开；这不是生产批准。仍未满足：真实网关试点，UAA-L16）。锁定前不把下列切片说成生产接入已就绪。S5 试点规模仍在 spec 的「待用户定」里，对应清单 UAA-L16。

| 切片 | 已在 `dev` 落地的内容 |
| --- | --- |
| S0 | 统一 API 接入契约文档（PR #55） |
| S1 | 结构化 attempt receipts、v1 MCP `receipts`、`receipt_source: gateway`（PR #56、#61） |
| S2 | `witan models --preset magpie`（PR #57） |
| S3 | 凭据存储、`witan auth`、`gateway` transport、CLI/MCP gateway context；不可用认证降级为该参与者的 `no_auth`（PR #59、#63、#74） |
| S4 | 订阅池声明字段、账本观测、MCP `quota_pools`（PR #58、#62） |

每项独立确认范围并先写 Spec。源码模块化属于 P4 独立议题，不能作为整理文档的附带改动。新成员可从台账中证据明确的限制项入手，由 RicLumen 决定产品优先级与架构取舍。

2026-11-02：owner 决定 Codex 与 Antigravity/Gemini 要能在 witan 里直接配置（原生官方登录），magpie 仍是可选网关。草案是 [native-official-login](docs/protocols/native-official-login.md)（draft）。`gateway` 仍只发 chat。统一 API spec 仍是 draft，不标成锁定。Codex Responses 这一条已有实现；Gemini `generateContent` 还没有。UAA-L16 的真实试点还没跑。
