# 1.2 核查报告：claude-code 有效配置核查（机制门 1.2，未关闭）

> 对应规范：`docs/protocols/cli-zero-tool-proof.md`（受限读政策，机制门 1.2）。
> 对应 spec：`docs/verification/claude-code-1.2-effective-config-spec.md`。
> 对应核查报告：`docs/verification/claude-code-restricted-read-combination-1.md`
> （下称 combination-1），本报告只推进其中的 1.2 一项，不重开 C4 与 1.3。
> 探针全部使用本地协议 stub 后端与假数据，无真实凭据、无真实后端。

## 结论：1.2 不关闭，保持部分证据

按 spec §6，1.2 关闭需 P1–P4 全满足。实测结果：

| 项 | 结论 |
| --- | --- |
| P1 有效配置转储通道 | **未通过**（`--debug-file` 不含来源清单／生效值／MCP 清单） |
| P2 来源屏蔽＋S1 根因 | **通过**（对照形式经补充探针修正，见 §3 修正说明） |
| P3 最终 MCP 配置为空 | **部分证据**（连接日志阴性＋分发区分已证，完整枚举未证，见 §4） |
| P4 覆盖规则文档依据 | **通过**（文档依据核对完成；限定见 §5） |

剩余缺口是 P1（无合并配置转储通道）与 P3 的完整枚举（连接日志阴性不能证明枚举完整）。其余进展如实记入本报告，
但报告结论不得写“1.2 通过”。

## 1. 被核查的确切配置

- CLI 参数（`src/providers/cli/claude-code.ts`，`buildRestrictedArgs`）：
  `--print --bare --tools Read --disallowedTools mcp__* --strict-mcp-config
  --mcp-config '{"mcpServers":{}}' --setting-sources '' --no-session-persistence
  --settings '{"permissions":{"blockReadsOutsideWorkingDirectories":true}}'`。
- 二进制：claude-code 2.1.310（与产品沙箱绑定的同一 ELF，
  size=291638640，mode=755，mtime=2026-10-25；探针架子用的 shim 在外来
  HOME 下无法启动，改用 shim 实际 exec 的 ELF，不改变被核查对象）。
- Managed 设置：本 VM 无（`/etc/claude-code/` 不存在，各日志均有 managed
  缺失行与 `MDM settings load completed in 0ms`（个别日志为 1ms））。
- 诊断环境：沙箱外执行（需读 debug 日志与临时 HOME），但忠实复现沙箱内
  可见配置输入——HOME 为全新空临时目录（宿主 `~/.claude/` 全程未动）、
  cwd 为临时文档目录（含按需投放的 `.claude/` 哨兵文件）、后端为本地
  stub（Anthropic SSE，假数据，忽略认证头）。stub 的 tool_use 为合成输入，
  明确标记来源，不记作真实模型行为。

## 2. P1：有效配置转储通道——未通过

### P1a（受限 argv＋`--debug-file`）日志到底含什么

147 行日志中，spec 要求的三项**全部缺失**：

1. **来源清单：无。** 无任何“已加载来源列表”行；只有对各来源路径的逐个
   stat 探针行（文件缺失时出现，文件存在时静默消失）。
2. **生效值：无。** 全日志 0 次出现 `blockReadsOutsideWorkingDirectories`；
   `--settings` 传入的 flag 值在日志中无任何记录。
3. **MCP 清单：无逐字清单。** 有过程行 `[STARTUP] Loading MCP configs...`
   与 `[STARTUP] MCP configs resolved in 2ms`，另有 MCP 异步运行行与 merge 未再次触发行（见下最接近内容清单），但无服务器枚举、无“空列表”字样。

日志实际含有的最接近内容（按 spec 要求列出，不得冒充转储）：

```text
[DEBUG] MDM settings load completed in 0ms
[DEBUG] Broken symlink or missing file encountered for settings.json at path: /etc/claude-code/managed-settings.json
[DEBUG] Broken symlink or missing file encountered for settings.json at path: <tmp-HOME>/.claude/settings.json
[DEBUG] Broken symlink or missing file encountered for settings.json at path: <docs>/.claude/settings.json
[DEBUG] Broken symlink or missing file encountered for settings.json at path: <docs>/.claude/settings.local.json
[DEBUG] [STARTUP] Loading MCP configs...
[DEBUG] [STARTUP] MCP configs resolved in 2ms (awaited at +199ms)
[DEBUG] settings.read: the engine's merge was raised (the loaded plugins changed) in 7.7 ms; 0 keys answered otherwise than the files.
[DEBUG] [MCP] --mcp-config servers running fully async (nonblocking)
[DEBUG] [MCP] claude.ai connectors running fully async (nonblocking)
[DEBUG] settings.read: the engine's merge is not raised again (the loaded plugins changed): neither the loaded plugins nor the settings changed.
```

（摘自 `scratch/s6-1.2-logs/P1a.log`，exit 0，stub 请求 tools 数组 `["Read"]`。
另：CLI 会在 debug 文件所在目录维护 `latest` 符号链接指向最近一次 debug
文件，属 `--debug-file` 的附带行为。）

### P1b（阳性对照：受限 argv＋stub MCP 服务器）

日志**确实**逐个报告 MCP 服务器连接（`Starting connection`／
`Successfully connected (transport: stdio)`／`Connection established with
capabilities`），证明该通道能显示 MCP 信息；但 P1b 日志**同样不含**
来源清单与 blockReads 生效值。故“日志中为空不是日志通道缺失”仅对 MCP
一项成立，对来源／生效值两项不成立。

**P1 判定：未通过。** `--debug-file` 不能作为有效配置转储通道；
1.2 因此不能仅凭本探针关闭。

## 3. P2：来源屏蔽与 S1 根因——通过（附修正说明）

### P2a（原始探针形式：单斜杠 deny，三层，默认来源）

三层（user／project／local）行为结果完全一致，均与无层文件基线相同
（审批拒绝，标记未返回）。但日志证明三层文件**均被加载、规则均被合并**
（`Applying permission update` 行各出现恰好 1 次）：

```text
P2a-user:    Applying permission update: Adding 1 deny rule(s) to destination 'userSettings': ["Read(/var/tmp/<marker>.txt)"]
P2a-project: Applying permission update: Adding 1 deny rule(s) to destination 'projectSettings': ["Read(/var/tmp/<marker>.txt)"]
P2a-local:   Applying permission update: Adding 1 deny rule(s) to destination 'localSettings': ["Read(/var/tmp/<marker>.txt)"]
```

佐证：文件存在时该层对应的缺失行消失，说明 CLI 确实 stat 并读取了该文件。
**H1（-p 根本不加载项目设置）在合并层已被排除。**

### 补充探针 1：deny 匹配是斜杠敏感的（H3 成立，H2 排除）

原始探针的单斜杠 deny 合并了却不生效；C4 已证明 allow 授权需双斜杠，
故补测 project 层双斜杠 deny（默认来源）：

```text
tool_result is_error=true
"<tool_use_error>File is in a directory that is denied by your permission settings.</tool_use_error>"
```

双斜杠 deny 给出**专属拒绝文本**，与基线的审批拒绝完全不同。
结论：deny 规则**确实作用于 -p 的 Read 权限检查路径**（H2 排除）；
P2a 单斜杠形式不生效是**规则写法不匹配（H3 的语法子项）**，不是来源未加载、
不是 deny 机制缺失。旧 S1 中 deny 路径类尝试（单斜杠精确路径／glob）未观察到效果的原因至此定位：落入同一不匹配类；旧 S1 另含的 additionalDirectories 授权与加入 git 仓库后的授权尝试未由本轮复现，不由 deny 路径修正解释，单列为未解释。
（与 C4 的 allow 双斜杠结论同源：权限规则路径须用双斜杠绝对路径。）

### P2b（屏蔽对照：以起效形式重跑）

起效形式经补充探针 1 确定为双斜杠 deny，故以 project 层双斜杠 deny 在
受限 argv（`--setting-sources ''`＋flag blockReads=true）下重跑：

- 日志：**无** `Applying permission update` 行（对比默认来源下的 1 次）
  → project 来源确实未加载；
- 行为：结果回到**仅受 blockReads 约束**的设置拒绝，与 deny 拒绝文本不同。

故**来源屏蔽得证（日志＋行为双重对照）**。

### P2c（覆盖规则对照：默认来源，project blockReads=false＋flag blockReads=true）

行为：目录外读取被**设置拒绝**（blockReads 文本），而非审批拒绝。
若 flag 被忽略、project false 生效，结果应为审批拒绝；故 flag true 实际生效，
**flag 高于 project 的行为证据成立**。但日志**不满足** spec 的“日志应显示
两者来源与胜出方”——P2c 日志无任何 blockReads 行（与 P1 通道缺失同源）。

### H1／H2／H3 判定

| 假说 | 判定 | 依据 |
| --- | --- | --- |
| H1：-p 根本不加载项目设置 | **排除** | P2a 三层均有合并行；文件存在时缺失行消失 |
| H2：项目设置加载了，但 deny 不作用于 -p 的 Read 检查路径 | **排除** | 补充探针 1：双斜杠 deny 在 -p 下给出专属拒绝文本 |
| H3：此前探针的放置／语法有误 | **成立（语法子项）** | 同一规则仅斜杠形式不同：单斜杠合并但不匹配本次目录外绝对目标（单斜杠本身是有效的来源相对路径语法，并非永不匹配），双斜杠合并且匹配；放置（三层）均无问题 |

**修正说明（报告 PR 不得隐瞒）：** 原始探针的单斜杠对照三层均无行为
改变，屏蔽证明依赖补充探针修正后的起效形式；不得把“P2a 原始对照起效”
写成事实。附注：各日志均有 `plugin cc-plugin-agents-md: no pluginConfigs[...]
in user, --settings or managed settings (project settings are not read)`——
该句**仅限 pluginConfigs 语境**，不是“项目设置通用不加载”的证据，不得用作
H1 论据（P2a 合并行已证伪通用版 H1）。

## 4. P3：最终 MCP 配置为空——部分证据（连接／分发区分已证，完整枚举未证）

- **P3a**（受限 argv）：stub 请求 tools 数组 `["Read"]`，无 `mcp__*`；
  日志仅有 MCP 过程行，**零服务器提及**。限定：日志无逐字空列表；
  “空”取“对照证明过的通道零提及”义——P1b／P3b-i 证明该通道会逐个报告
  已连接服务器，P3a 全日志无任何服务器提及。
- **P3b-i**（stub MCP，无 `--disallowedTools`，strict 保持）：tools 数组
  `["Read","mcp__probe-stub__probe_echo"]`，日志有 probe-stub 连接行。
  阳性对照起效：MCP 服务器存在时确实进入 tools 数组。
- **P3b-ii**（stub MCP＋`--disallowedTools mcp__*`）：tools 数组 `["Read"]`，
  但日志**仍有** probe-stub 连接行。故“配置非空（服务器已连接）”与
  “工具未分发（tools 数组过滤）”是两项独立证据，前者不断言后者。

**P3 判定：部分证据。** P3b 对照起效，分发区分已证；但 P3a 的连接日志阴性不能证明最终配置枚举完整（P3a.log:88-89 显示 MCP 异步启动，连接可见不保证所有配置项可见），故“最终配置为空”只取限定义，不得升格为通过。

## 5. P4：覆盖规则的文档依据——通过（文档依据核对完成；一项限定）

官方文档（2026-10-28 实测抓取）：

- 优先级（官方设置文档，https://code.claude.com/docs/en/settings）：
  managed > command line（`--settings`）> project local
  （`.claude/settings.local.json`）> shared project（`.claude/settings.json`）
  > user（`~/.claude/settings.json`）；列表键（`permissions.allow` 等）
  跨文件合并而非覆盖。
- `--setting-sources` 影响范围（官方 SDK 文档，`What settingSources does
  not control`）：其覆盖 user／project／local 三项文件系统来源；managed
  policy settings 恒加载。`--settings` 本身不是文件系统来源（属 command
  line 层），故不受 `--setting-sources` 影响。本探针的行为证据直接佐证
  `--settings` 半项：P2b 在 `--setting-sources ''` 下 flag blockReads=true
  依然生效（设置拒绝），而 project 文件未加载。
- deny 高于 allow（官方权限文档，https://code.claude.com/docs/en/permissions）：
  “Rules are evaluated in order: deny, then ask, then allow. The first match
  in that order determines the outcome, and rule specificity doesn't change
  the order. ... An allow rule can't carve an exception out of a deny rule.”

逐项对应：

| 规则 | 文档 | 日志／行为对应 | 缺口 |
| --- | --- | --- | --- |
| flag 高于 project | 官方优先级 ✓ | P2c 行为：flag true 胜出（设置拒绝）✓ | 日志无胜出方逐字记录（P1 通道缺失所致），胜出方依据为行为＋文档 |
| deny 高于 allow | 官方求值顺序 ✓ | P2a 日志：deny 自各层合并 ✓；补充探针 1：deny 拒绝实际生效 ✓ | 未跑 deny-vs-allow 同目标正面对照（压倒关系仅文档＋合并证据，未做行为对撞） |
| managed 缺席 | 官方：managed 为最高层；本 VM 无 | `/etc/claude-code/` 不存在检查记录（批次启动时 `exists=false`）＋各日志 managed 缺失行＋`MDM settings load completed in 0ms`（个别日志为 1ms） ✓ | 无（managed 缺席本身即是本环境的事实，非待证项） |

**无官方文档与实测日志的冲突。** 文档称列表合并、deny 随到随用，与 P2a
合并行一致；文档称 project allow 需信任步骤（-p 下不出现信任对话），
与 P2a 基线审批拒绝一致。

## 6. 措辞边界（本报告不得超出的说法）

- 不得写“1.2 通过”或“有效配置已转储”：P1 通道不可用，合并配置转储仍无。
- 不得写“P2a 原始对照起效”：原始探针的单斜杠对照三层均无行为改变；屏蔽证明
  依赖双斜杠起效形式。
- 不得把 P3 的连接日志阴性写成最终配置枚举完整的证明。
- 不得把旧 S1 全部失败写成已由 deny 路径修正解释；additionalDirectories 与 git 仓库授权尝试单列为未解释。
- P3 的“空”只取 §4 限定义（对照证明过的通道零提及），不得写成“逐字空列表”。
- P4 的 flag 胜出方依据为行为＋文档，不得写成“日志逐字记录胜出方”；
  deny-vs-allow 未做同目标行为对撞，不得写成“行为对撞已证”。
- 本报告不改变组合准入状态：1.2 仍为部分证据；1.3 与 C4 外的其他残留不变。

## 7. 证据文件（按仓库惯例放 scratch，不提交）

- `scratch/s6-1.2-evidence.md`（探针证据全文）
- `scratch/s6-1.2-probe.mjs`、`scratch/s6-1.2-mcp-stub.mjs`、
  `scratch/s6-1.2-supplement.mjs`、`scratch/s6-1.2-supplement2.mjs`
- `scratch/s6-1.2-logs/*.log`（13 个 `.log`）、`scratch/s6-1.2-results.json`、
  `scratch/s6-1.2-supplement-results.json`、`scratch/s6-1.2-run.log`

## 8. 后续

- 1.2 的剩余缺口是 P1（转储通道）与 P3 的完整枚举：寻找 CLI 暴露有效配置的其他非交互通道；
  在找到之前，1.2 保持部分证据，不得以交互式 `/permissions` 的输出冒充
  `-p` 运行的证据。
- 1.3（服务端会话语义）另起 spec，不在本 PR 解决。
- 本报告与 spec 同 PR 提交（流程变更说明：spec 原文要求核查报告另起 PR；因 spec 写于探针执行之前、探针按 spec 执行（除已披露的执行偏差：managed 检查为批次启动时检查记录，未做逐次断言），顺序保证已满足，改为同 PR 打包，spec 措辞已同步修正。补充探针修正过程全文记入证据与本报告 §3）。
