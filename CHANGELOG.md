# Changelog

记录可核实的用户可见变化，分类遵循 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)。
产品版本采用 SemVer，与合议协议 v1/v2 分开编号。

## [Unreleased]

### Added

- `openai-responses` 传输与 `codex-responses` 预设。官方 `POST https://api.openai.com/v1/responses`，`stream: true`、`store: false`。ChatGPT 订阅走 Sign in with ChatGPT（`witan auth login`：本机动态注册的 `oaiapp_` 客户端、稳定的 `urn:uuid` host id、`agent_name_hint=witan`、PKCE S256、`127.0.0.1` 回调）。API key 仍用 `witan auth add-api-key`，同一条传输。只有 `response.completed` 是回答；不完整、失败或提前结束的流失败且不交部分正文。连接被拒绝是 `local-unreachable`，不是上游错误。回执 `source` 为 `direct`。不读、不刷新 `~/.codex/auth.json`，不用 Codex CLI client id，不调用 `chatgpt.com/backend-api`，不发送 `chatgpt-account-id`。`codex`、magpie、deepseek 预设不变。Gemini `generateContent` 仍未实现。这不是生产批准；native-official-login spec 仍是 draft。

### Fixed

- 全新机器上没有 `~/.witan` 时，`witan doctor -c <cfg>` 与 `deliberate` 不再因 `mkdir ~/.witan/auth` 报 `ENOENT`。凭据目录的缺失父目录按 0700 创建；已经存在的父目录保持原权限，符号链接或非目录父路径仍拒绝。目录本身的 0700、属主与符号链接检查不变。
- `witan doctor` 对连不上的本地 gateway（例如 magpie 在 `127.0.0.1:3425` 没在听）报错，不再印 OK。连接被拒绝标为 `local-unreachable`，不是 `upstream_error`。还没有模型、但端口拒绝连接的 gateway source 同样报这个错误，不跳过。认证不可用时仍是 `no_auth`，不先探端口。
- v2 多方向收敛时，decider 回复无法解析记为 `blocked(validation_failed)`，`stop_reason` 同为 `validation_failed`。Phase 6 有界修订的稿或复核无法解析、或行动校验失败，同样记为 `validation_failed`，不再记成 `provider_failure` / `quorum_failed`。调用本身失败仍是 `provider_failure`。
- v2 省略 `K_select` 时默认为 `min(3, n−1)`（n 为 deliberator 人数）。3 人首选票循环不再把每个方向都送去精修。显式配置的 `K_select` 不变。
- v2 没有可用 embedding（未配置，或编码返回失败）且候选池不超过 3、入围至少 2 个时，把全部成对一次交给 decider 判断是否相同。`dedup_strict=true` 仍然直接 blocked。候选池超过 3 个、只有 1 个入围，或长度策略无法完成，仍保守不合并。
- v2 行动项可带可选 `verification`（如何确认做完）。缺省时字段不出现；给出但不是非空字符串则该行动无效。
- v1 交叉质疑包含接收者自己的上一轮回答（标明是自己的），更早轮次仍然不进入。
- v1 省略 `max_rounds` 时默认 2 轮。显式配置和 `--rounds` 仍覆盖。MCP `effort` 的 1/2/3 映射不变。
- CLI 人话输出和 Markdown 报告打印信息缺口与 `gapsBlockConclusion`。v1 同时打印核验 issues。v2 同时打印仍开放的 major/blocker 风险、异议，以及确认票计数和理由。
- v1 匿名标签整场固定。交叉质疑、后几轮，以及总结、核验、决策看到的辩论稿都用同一套观点A/B/…；真实 id 只出现在结果的 `participantLabels`（MCP 为 `participant_labels`）和断点里。旧断点没有这份映射时，续跑为剩余的模型可见文本重新分配。
- v1 不再因为 summarizer 的格式失败清掉 decider 已经批准的行动。是否清空只看 decider 自己的解析、核验是否为 `unknown`，以及 `gapsBlockConclusion`。summarizer 的错误仍留在 `parseErrors`，运行仍是 partial。核验失败（`failed`）降为 partial 的规则不变。
- v2 多方向收敛时，最终行动包由 host 从所选方向的精修行动原样组装。decider 只选方向、写理由、回应异议，不再改写行动包，因此批评者已经确认的风险处理不会因为换稿而失效。
- v2 确认票同时 accept 且 `gaps_block_conclusion` 为 true 时，按弃权计票（仍算响应，不计赞成）。不新增 status，也不因此清空行动项；共识等级按计票后的赞成数用既有规则计算。
- v2 确认票必填 `reason`（1–100 字）。缺失或超长则整票无效。理由写入结果的 `confirmation_votes`（含计票后的 vote、提交的 vote）和 Markdown 报告。
- Phase 4 批评（初审、修正复核、Phase 6 修订复核共用）把台账里已有、但不是 blocker 的风险 ID 写进 `blocking_unresolved` 时，不再整份作废。该 ID 被去掉并记入审计（`blocking_unresolved_non_blocker_dropped`）；审查的 verdict 与 `new_risks` 仍有效。未知或越界 ID 仍整份作废。批评提示词写明只能填写台账中标记为 `[blocker/…]` 的 ID，并列出当前允许的 ID。
- Phase 5 给兼任审议者的 decider 看异议证据时，去掉其本人的投票理由。匿名 `[Vk]` 不标明哪条是自己的发言；引用自己会被 No self-approval 丢掉，该方向若只剩这一条理由，运行会 `blocked(validation_failed)`（结论为 Decider dissent missing required ids）。去掉后若该方向没有剩余证据，沿用无投票理由时的 goal/key_actions 回退引用。
- `block_reason: validation_failed` 的 `stop_reason` 为 `validation_failed`，不再默认印成 `quorum_failed`。重确认额度用尽仍是 `round_cap`。
- ```json 代码块在字符串值里再出现 ```（例如字段中的 ```typescript 示例）时，提取器不再停在第一处结束围栏。结束围栏按先后尝试，第一段能 `JSON.parse` 的内容胜出。没有 ```json 围栏报 `no ```json block found`；围栏合上了但解析失败报 `invalid JSON`。
- v2 输出帽只比较可见回答。OpenAI 兼容 usage 的 `completion_tokens` 含 `reasoning_tokens` 时，帽用两者之差（reasoning 不超过 completion）；结算和预算仍按完整 completion 记账。`T_upper` 不为推理另留额度：推理量调用前不可知，结算可以超过该次预留，下一次预留若因此超过 `consensus_v2.budget_cap_tokens` 则不再发请求。
- Phase 2 票面要求裸标签（材料标题里的 A/B/C）。提示词不再写成「方案 C」。解析只额外接受「方案」这一个前缀；其他前缀仍是未知标签，整票作废。
- 每次模型调用有期限，默认 10 分钟，与 CLI transport 相同。参与者 `call_timeout_ms` 优先于连接上的同名字段。gateway、openai-compatible、gemini-api 与 v1 引擎都执行它；超时记为失败尝试，不挂起运行。MCP `max_duration_ms` 到期会中止运行，job 成为终态 `timeout`（无结果、断点删除），不再在后台继续花钱。
- 未设置 `consensus_v2.budget_cap_tokens` 时，默认按审议人数缩放（每人 100000，至少按 2 人计；3 人为 300000）。旧的固定 205000 会拦住一次普通的 3 人运行（约 330 字议题的 T_upper 为 209058）。准入被拒时，结论写明要提高的配置键 `consensus_v2.budget_cap_tokens` 以及至少要设的值。
- 用量已报告时，回执来源不再把直连和未知都写成「回执报告」：`direct` 为「直连报告」，`unknown` 为「来源未知」，`gateway` 仍为「网关报告」。

### Changed

- 配置 `quota.pool_state: verified` 不再能加载。证据绑定（来源、连接与路由版本、单次还是固定路由、撤销规则）还没落地，加载器与账本写入都会拒绝这个词，错误指向 UAA-L08。请改成 `declared` 或 `unknown`。已经写在 quota.json、断点或 jobs.json 里的 `verified` 读回来是 `declared`，不是归属已核验。人类展示不再把该词渲染成「已证实」。
- 统一 API spec 仍是 draft。`docs/protocols/unified-api-access.md` 的生产就绪验收（UAA-L01–L20）里，UAA-L05、UAA-L06、UAA-L08、UAA-L11、UAA-L15、UAA-L17、UAA-L18 已满足，UAA-L19 改为范围外（生产生成仅 chat，不是 responses / anthropic / gemini 已实现）。UAA-L08 的满足是拒绝 `verified`，不是证据绑定已落地。UAA-L11 是 magpie 预设改走 `connection` + 四态 auth，不是生产批准。UAA-L17 是方向 C 映射表：magpie 网关连接与原生官方订阅登录各一张，判定只使用满足 / 不满足 / 未知。这不是生产批准，也不表示每一格都是满足。UAA-L18 是连接补上 `quota_pool`、`capability`、`visibility`，并把 `restricted_read` 的代理字段拆到连接上；旧的参与者级 quota、混写 restricted_read、openai-compatible magpie 配置仍能加载。这不是生产批准。仍未满足的是 UAA-L16。ROADMAP / README 指向该清单，不把 S0–S4 写成生产接入已就绪。
- 连接可以声明 `quota_pool`（`pool_state` 仍只有 `declared` / `unknown`）、`capability`（生产生成只有 `chat` 或 `none`，工具为 `none`）和 `visibility`（`direct` / `gateway`）。省略时 chat 连接补 `{ generation: chat, tools: none }`，`visibility` 补 `gateway`。gateway 参与者不能把连接标成 `direct`。magpie 预设写 `quota_pool.pool_state: unknown`，实时窗口仍标为 magpie 所报，不写入剩余额度。
- `restricted_read` 只保留沙箱目录（`home_dir`、`cover_dirs`、`keep_dirs`）。代理地址改到参与者 `connection` 的 `endpoint`。旧配置里写在一起的 `proxy_url` 会在加载时收进 `proxy-<id>` 连接。沙箱的 `extraEnv` 不能覆盖 `HOME`、`PATH`、`TMPDIR`、`LANG` 或代理变量名。wrapper 不再默认 `ANTHROPIC_BASE_URL`；claude-code 在连接没写 `proxy_env_var` 时仍使用这个名字。
- 回执展示把「回执未报」「上游未报」「上游是否报告未知」分成三个独立事实，不收成互斥枚举。chat JSON 的布尔字段 `upstream_reported` 才证明上游报了或没报模型名；网关回执没有这份元数据时，上游是否报告为未知。
- 回执 `source` 由传输判定。`receipt_source` 仍可写在旧配置里，但不能改写来源：`gateway` 恒为 `gateway`；`openai-compatible` 只在默认端点（没有自定义 `base_url`、也没有 `OPENAI_BASE_URL`）时为 `direct`，否则为 `unknown`。
- `witan models --preset magpie` 写入 chat 连接、四态 auth（本机 `mode: none`；其它地址 `mode: unknown`，直到用既有 `witan auth add-api-key` 加上 bearer）和 `transport: gateway` 的参与者。不写占位 `api_key`，不读 magpie 的配置文件。发现请求连接 origin 的 `GET /v1/models`，不放宽 host 转发白名单。配额展示 magpie `GET /v1/magpie/quotas?kept=1` 报告的窗口（`used`、`resetsAt`、`unit`，以及存在时的 `limit` 与 `balance`；源码没有 `remaining`），池状态保持 `unknown`，且不拦截调用。回执记下 `X-Magpie-Provider` / `X-Magpie-Model`，标为网关所报。旧的 openai-compatible magpie 配置仍能加载。
- v2 CLI 在模型调用数之后打印回执和配额池（与 v1 同一套展示）。MCP v2 结果外层有 `receipts`，字段来自结果上的 `usage` 账本；没有账本的旧结果投影为 `[]`。

## [0.7.0] - 2026-10-31

发布记录：签注 Tag `v0.7.0` 指向 main 提交 `4ed5bef`（其 main CI Run 41183338390 为 success）；GitHub Release：https://github.com/RicLumen/witan/releases/tag/v0.7.0 。未发布 npm 包。

自 `v0.6.0`（`c3d7f50`）以来合入 `dev` 的用户可见变化。统一 API spec（`docs/protocols/unified-api-access.md`）仍是 draft；下面的 S0–S4 是已落地的代码切片，生产接入尚未锁定。

### Added

- 信息缺口回执：v1/v2 结果带 `information_gaps` / `gaps_block_conclusion`，补料后重开一局闭环（PR #41–#43）。
- 阶段断点续跑：`checkpoints.json`、MCP `resume_deliberation`、派生状态 `checkpointed`、关闭时暂停而不是记失败。CLI 没有 `witan resume`（PR #44–#46）。
- `witan tune`：对 v1 的轮数 × `reasoning_effort` 跑网格并写建议报告，不改现有默认值（PR #47–#48）。
- claude-code `restricted_read`：unshare 沙箱内只暴露 Read；准入要求证据与本次实现+配置匹配。`codex-cli` 配置该字段在加载时拒绝（PR #50、#64）。
- 尝试回执：v1 结果与 MCP 外层 `receipts`；`receipt_source` 可标 `gateway`（S1，PR #56、#61）。
- gateway 接入：`witan models --preset magpie`（S2，PR #57）；凭据存储与 `witan auth`（import / add-api-key / status / logout）、`gateway` transport（S3，PR #59、#63）。
- 订阅池声明、账本观测，以及 MCP 结果外层 `quota_pools`（S4，PR #58、#62）。MCP 外层同时有 `runtime_metadata`（思考强度快照，未记录为 null）。
- `package.json` 的 `engines.node` 为 `>=22`。CI 与发布验收仍用 Node 24.19.0 / npm 11.9.0（PR #75）。

### Changed

- 审议准入：`toolPolicy: disabled` 按构造通过；其余 transport 必须带与本次启动匹配的受限读证据。只声明 `sandboxed` 不准入。
- 移除未使用的 `@anthropic-ai/sdk`。`anthropic-api` 仍由工厂明确拒绝（PR #68）。
- CI 在 Ubuntu runner 上放开非特权 user namespace，并以 `WITAN_REQUIRE_SANDBOX=1` 跑测试：沙箱探针失败即失败，不再记成跳过（PR #71）。不再为沙箱测试改换 GNU coreutils。
- 受限读子进程登记到 CLI 进程跟踪，关闭时可以回收（PR #75）。
- 删除类型或更早校验已经使之不可达的防御分支（PR #81）：v1 roster、oauth refresh 取值与审议 abort 信号因此收窄。不改变对外行为。
- 包版本由 `0.6.0` bump 为 `0.7.0`。CLI `--version` 与 MCP `initialize.serverInfo.version` 继续在运行时读取 package.json；dist 不含版本字面量。

### Fixed

- 受限读 unshare 沙箱在 Ubuntu 26.04 默认的 rust-coreutils 上不再 fail-closed。假 `/proc/self/exe` 指向 CLI 时，rust-coreutils 会拒绝名字不同的工具；准备脚本在假 `/proc` 挂上之后不再调用 coreutils（标记用 shell 重定向），校验和与符号链接也不再依赖 GNU `cut` 与 `ln -n`（PR #79）。
- `witan tune` 与 `witan deliberate`、MCP 共用状态锁和持久 quota 账本：网格上的模型调用计入同一 `quota.json`，锁被占用时拒绝启动，完成、失败和 SIGINT/SIGTERM 都会释放锁。日配额在网格中途耗尽时，当前任务按审议结果保留，尚未开始的任务记为 blocked 而不再调用模型。`--mock` 不记账；`WITAN_STATE_VOLATILE=1` 不落盘，但本次进程内仍共用内存账本。
- `witan deliberate` 与 `witan tune` 在 SIGINT/SIGTERM 时中止运行、回收 CLI 子进程并释放状态锁，退出码为 128+信号，不把中断印成成功（PR #72、#76）。
- `witan doctor` 与 `witan tune` 在配置含 gateway 参与者时使用与 deliberate 相同的 gateway context，不再因缺少 context 崩溃。doctor 按预检如实报告每个参与者的可用性。
- gateway 参与者认证未配置或不可用（声明缺失、模式 unknown、凭证不存在或读不了）时只降级该参与者（`no_auth`），审议按既有 quorum 规则继续或 fail-closed。resume 在调度任何调用前拒绝该不可用凭证（`ResumeRefusedError`，断点保留）（PR #74、#78）。
- `openai-compatible`、`gateway`、`gemini-api` 在 token 上限或内容过滤停因时拒绝该次回答（`IncompleteGenerationError`），截断文本不作为该参与者的完整输出；v1 记 `ok: false`，v2 记缺席。字段缺失不推断为截断（PR #73）。截断回答仍附带已报告的 usage：v2 结算该用量并保持缺席，v1 在 `ok: false` 上保留回执、不保留截断正文（PR #78）。
- 沙箱 `SecurityFailure` 会替换更早的 abort（PR #78）。
- 受限读代理不再把下游 `Host` 头转发给上游（PR #52）。

## [0.6.0] - 2026-10-24

发布记录：签注 Tag `v0.6.0` 指向 main 提交 `c3d7f50`（其 main CI Run 40012340700 为 success）；GitHub Release：https://github.com/RicLumen/witan/releases/tag/v0.6.0 。未发布 npm 包。

### Added

- 思考强度运行时编码（ROADMAP 第 7 项）：参与者 `reasoning_effort` 预设在运行时按 (transport, model) 经能力目录解析并真实进入生成请求——codex-cli 用 `-c model_reasoning_effort`、OpenAI 兼容端点用顶层 `reasoning_effort` 字段、Gemini 用 `generationConfig.thinkingConfig.thinkingLevel`，原生档位值透传、不做归一化。目录外（未核实）值在有编码通道时照原值发送，端点报错绝不自动剥参数重试；目录内无效值在配置加载时剔除并告警、运行时解析再次剔除并记入诊断；无编码通道的 transport（claude-code、mock）遇未核实档位在生成前明确失败，绝不静默丢弃（spec：docs/protocols/reasoning-effort-runtime.md）。
- 思考强度诊断报告：每次运行按参与者冻结一份快照（请求值 / 运行时解析后的请求配置值 / 状态 unset·ok·unverified·invalid；该值只表示 witan 解析后用于构造请求的值，不代表已发送或被服务端采用）；MCP 作业结果外层新增 `runtime_metadata` 暴露并随终态作业落盘（旧作业读为未记录、不伪造）；CLI 运行开始打印一行式汇总、人类报告增 Configuration 小节。v1/v2 协议结果结构逐字不变。

### Changed

- 包版本由负责人确认由 `0.4.0` bump 为 `0.6.0`（0.5.0 未 bump 包版本；自本次起 CLI `--version` 与 MCP 产品版本与发布线对齐，统一读取 package.json）。
- `witan models` 保存提示与模型指南文案如实化：预设已真实生效，并注明与合议协议 `effort`（轮数）参数相互独立。

## [0.5.0] - 2026-10-23

发布记录：签注 Tag `v0.5.0` 指向 main 提交 `2dec9c2`（其 main CI Run 39973707867 为 success）；GitHub Release：https://github.com/RicLumen/witan/releases/tag/v0.5.0 。未发布 npm 包。

### Added

- 人工委派 HIL（ROADMAP 第 5 项）：`create_human_assignment` / `close_human_assignment` 两个 MCP 工具——host 把自己办不了的行动建成结构化委派，witan 渲染冻结的人读清单（manifest，确定性模板 v1：风险三态与来源标注、确认清单、回报模板、授权声明），人执行后经 host 以既有 `report_receipt` 回账（新增可选 `assignment_id` / `human_source` 关联与来源记账，含关闭后迟报）；`handoff_status` 附加委派投影（状态/逾期派生/关联回执）与 `include_manifests` 原文取回（spec：docs/protocols/hil-handoff.md；指南：docs/guides/handoff-and-hil.md）。

## [0.4.0] - 2026-10-23

发布记录：签注 Tag `v0.4.0` 指向 main 提交 `ecfbce6`（其 main CI Run 39899926528 为 success）；GitHub Release：https://github.com/RicLumen/witan/releases/tag/v0.4.0 。未发布 npm 包。

### Added

- `witan models` 模型发现 + 多选参与者（spec：docs/guides/witan-models.md）。
- Provider preset 目录：`witan presets` 列表 + `witan models --preset <id> [--as <name>]` 一键生成连接（spec：docs/guides/provider-presets.md）。
- Host 行动交接与执行回执协议：5 个 MCP 工具（create_handoff / add_host_action / report_disposition / report_receipt / handoff_status），决策包快照交接 + host 处置/回执对账（spec：docs/protocols/handoff-receipts.md）。
- 状态持久化与重启恢复：终态 job、handoff 事件日志、quota 账本落盘（同步写 + fsync、提交边界故障即停），CLI/MCP 共用单写者状态锁，`witan state export` 导出逐文件可见快照；运行中 job 不落盘、不伪造恢复（spec：docs/architecture/persistence.md）。
- 架构、协议、配置、Provider、MCP 和研发指南，历史 Review 导航与逐问题台账（P1/P2）。
- PR 与所有分支 push 的只读 GitHub Actions 工作流：干净安装、离线测试、类型、构建、dist 一致性和 CLI/MCP smoke。
- 发布流程与 PR 模板；CI 已在远端对 PR 与 release 分支推送多次运行通过。

### Changed

- 当前包版本由负责人确认为 `0.4.0`；CLI 和 MCP 产品版本统一读取 package.json。
- MCP 客户端 smoke 使用仓库相对入口和独占临时配置，可跨工作目录运行；请求、总时长及进程清理均有期限。

### Fixed

- 补齐锁文件中 esbuild、Rollup 和 fsevents 的 49 个可选平台条目；已有依赖版本和声明范围没有变化。
- 全库深度评审修复（5 项 P1）：v2 默认路径曾绕过 quota 调度、Gemini 生成调用无截止时间、模型发现错误信息回显凭据、配置原子替换丢失 0600 权限、配置保存静默覆盖并发修改，均已修复。
- 协议真实性修复：畸形确认票曾被计入确认结果、decider 未获完整决策材料且授权可缺书面理由、refine_rounds 配置多轮实际只跑一轮，均已修复。

## 历史记录边界

仓库保留 `v0.1.0`、`v0.2.0`、`v0.3.0`、`v0.3.1` 四个历史 Tag，本文件不补造发布日期或 GitHub Release。
旧包元数据曾为 `0.1.0`，不能据 Tag 推断过去 npm 包的实际版本。
原始 [Review](docs/reviews/README.md) 和 [E2E partial 记录](validation/README.md)保留原结论；本轮治理没有关闭延期的业务缺陷。
