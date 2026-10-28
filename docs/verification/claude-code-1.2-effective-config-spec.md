# Spec：关闭机制门 1.2（有效配置核查）——claude-code 受限读组合

> 对应规范：`docs/protocols/cli-zero-tool-proof.md`（受限读政策，机制门 1.2）。
> 对应核查报告：`docs/verification/claude-code-restricted-read-combination-1.md`
> （§2、§6、§9，下称 combination-1）。
> 状态：spec（写于探针执行之前；核查报告与本 spec 同 PR 提交——原“另起 PR”要求改为同 PR 打包，顺序保证不变）。

## 1. 目标

把 combination-1 中“部分证据”的机制门 1.2 推进到可判定状态：要么以
可复现的证据关闭 1.2，要么以实测证明某子项不可判定、继续保持部分证据
（不得谎称通过）。1.2 关闭后，claude-code 受限读组合的机制门只剩 1.3
（服务端会话语义，另起 spec）。

## 2. 背景：1.2 缺口的确切内容

combination-1 已证明（§8）：`--settings` 传入的
`permissions.blockReadsOutsideWorkingDirectories=true` 在 `-p` 模式下
实际加载并生效（CLI 生成的 tool_result 拒绝信息引用该设置与工作目录）。
未覆盖的三项缺口：

1. **完整有效配置转储未拿到**：合并后配置、来源／覆盖关系、最终 MCP
   配置确实为空，均无直接证据。`--debug` 在 `-p` 模式下不向 stderr
   输出工具／配置日志；debug 实际写 `~/.claude/debug/` 文件，沙箱内不可见。
2. **来源屏蔽未证实（S1）**：文档内 `.claude/settings.json`
   （blockReads=false）在 `--setting-sources ''` 下未改变结果，但无法区分
   “来源被屏蔽”与“该配置下根本不加载”。为区分而做的阳性对照均未生效：
   deny 精确路径、deny glob、additionalDirectories 授权、授权 + git 仓库
   四种项目设置在默认来源下均未观察到效果。
3. **MCP 区分未做**：各轮 tools 数组均无 `mcp__*` 工具，只证明未向模型
   提供 MCP 工具，不证明最终 MCP 配置确实为空。`/status`、`/config`、
   `claude doctor` 为交互会话入口，不适用于本组合的 `-p --bare` 运行。

## 3. 范围

### 3.1 在内

- 被核查的确切配置：`src/providers/cli/claude-code.ts` 的
  `buildRestrictedArgs`（claude-code 2.1.310，本 VM 实测版本）：
  `--print --bare --tools Read --disallowedTools mcp__* --strict-mcp-config
  --mcp-config '{"mcpServers":{}}' --setting-sources '' --no-session-persistence
  --settings '{"permissions":{"blockReadsOutsideWorkingDirectories":true}}'`。
- 探针 P1–P4（§5），全部使用本地协议 stub 后端与假数据，**不使用真实凭据、
  不连真实后端**。
- 探针执行环境对沙箱内可见文件系统的忠实复现（§4）。

### 3.2 不在内（非目标）

- 1.3 服务端会话语义（另起 spec）。
- C4 结果级隔离（已由 combination-2 关闭，不重开）。
- 真实模型主动调用（另列，不混入机制结论）。
- 修改 `src/` 产品代码：探针只诊断；若探针证明受限配方本身不足
  （例如项目设置可覆盖 flag 设置），则只报告、不擅自修，修复另起 spec
  与 PR。
- 交互式核查入口（`/status`、`/config`、`claude doctor`）不作为 `-p`
  运行的证据；仅在探针设计说明中解释为何不适用。

## 4. 探针环境：忠实复现原则

诊断运行在受限沙箱**之外**执行（需要读取 debug 日志与临时 HOME），但必须
复现沙箱内 CLI 进程可见的配置输入，否则诊断结论不能外推到受限配方：

- HOME = 全新空临时目录（复现沙箱内 tmpfs 覆盖的 HOME；宿主 `~/.claude/`
  全程不可见）。
- cwd = 临时文档目录，内含探针投放的文档与（按探针需要）`.claude/` 哨兵文件
  （复现沙箱内只读挂载的 `/tmp/docs`；诊断运行中文档目录可写与否不影响
  配置解析结论，但哨兵文件内容必须与沙箱内一致）。
- 后端 = 本地协议 stub（讲 Anthropic SSE，忽略认证头，只 serves 假数据），
  与 combination-1 §9 同款链路；stub 的 tool_use 为合成输入，明确标记来源。
- 探针批次启动时断言 `/etc/claude-code/` 不存在（本 VM 无 managed
  settings），并以各日志的 managed 缺失行佐证；未做每次运行前的逐次断言，报告不得称完全按逐次断言执行（若存在，managed 设置成为最高优先级输入，必须先记录再探针）。
- 二进制 = 仓库 `buildRestrictedArgs` 绑定的同一 claude 二进制
  （`~/workspace/bin/claude`，2.1.310），版本号 + 文件身份一并记录。

## 5. 探针设计

证据标准与 S7 相同：执行层证据优先；模型自报永远只是佐证，不单独成证。
每项探针必须有阳性对照（证明探针通道本身能观测到目标现象），否则阴性
结果不计为通过。

### P1：有效配置转储通道（`--debug-file`）

问题：`--debug` 的 stderr 在 `-p` 模式下无配置日志；debug 文件在沙箱内不可见。
本机实测 help 证据：`--debug-file <path>` 可把 debug 日志写到指定路径
（并隐式启用 debug 模式）。

- P1a：诊断运行（受限 argv + `--debug-file <宿主可读路径>`，stub 后端），
  检查日志是否含有：加载的设置来源清单、合并后
  `blockReadsOutsideWorkingDirectories` 的生效值、MCP 服务器加载清单。
- P1b（阳性对照）：同一运行改带一个可观测的 MCP 服务器
  （`--mcp-config` 指向本地 stub MCP 服务器）与一个可观测的 flag 设置，
  确认两者都出现在日志中——证明“日志中为空”不是日志通道缺失。
- 通过标准：P1a 日志同时满足：(i) 来源清单显示 user／project／local
  均未加载（`--setting-sources ''` 生效）；(ii) flag 设置的 blockReads 值为
  true 且被标记为生效来源；(iii) MCP 服务器清单为空。
- 若 P1a 日志根本不含合并配置／来源／MCP 清单：P1 判为通道不可用，
  1.2 保持部分证据，报告必须写明日志实际含有的最接近内容，不得以其他
  间接证据冒充转储。

### P2：来源屏蔽与 S1 阳性对照失效的根因

目标：区分三个假说——H1：`-p` 模式根本不加载项目设置；H2：项目设置加载
了，但 deny 规则不作用于 `-p` 的 Read 权限检查路径；H3：此前探针的
放置／语法有误。

- P2a（分层放置对照）：同一 deny 规则（deny 读取某标记路径）分别放在
  三层：user 层（临时 HOME 内 `~/.claude/settings.json`）、project 层
  （文档目录 `.claude/settings.json`）、local 层
  （文档目录 `.claude/settings.local.json`），默认来源（不带
  `--setting-sources`），stub 链路 + `--debug-file`。记录每层：日志是否显示
  该来源被加载、该规则是否出现在合并配置中、标记读取是否被拒绝。
- P2b（屏蔽对照）：P2a 中起效的层，在受限 argv（`--setting-sources ''`）
  下重跑，记录该层是否从日志来源清单中消失、标记读取是否恢复为仅受
  blockReads 约束（即哨兵不再改变结果，且日志证明其来源未加载，而非
  “加载了但被覆盖”）。
- P2c（覆盖规则对照）：默认来源下，project 层 blockReads=false 与 flag
  层 blockReads=true 并存，stub 目录外读取应被拒绝（flag 优先级高于
  project），且日志应显示两者来源与胜出方。结合 P1 的来源清单，覆盖关系
  必须同时有文档依据（厂商优先级说明）与行为观测。
- 通过标准：P2a 至少有一层阳性对照起效（从而 H3 被排除或定位），且 P2b
  证明 `--setting-sources ''` 下起效层确实未加载；若 P2a 三层全不起效，
  则 H1 或 H2 成立，报告必须写明日志证据指向哪一个（来源清单有无该层、
  合并配置有无该规则），不得把“三层全不起效”写成“屏蔽已证实”。

### P3：最终 MCP 配置为空

- P3a：受限 argv（`--strict-mcp-config` + 空 `mcpServers`）诊断运行，
  `--debug-file` 日志中的 MCP 服务器清单必须为空，且 tools 数组无 `mcp__*`
  （与 combination-1 §8 一致）。
- P3b（阳性对照）：`--mcp-config` 改指一个本地 stub MCP 服务器（且
  `--strict-mcp-config` 保持），日志必须出现该服务器；再叠加
  `--disallowedTools mcp__*`，tools 数组必须无 `mcp__*`——证明“空清单”
  与“工具未分发”是两项独立证据，前者不断言后者。
- 通过标准：P3a 清单为空且 P3b 对照起效。

### P4：覆盖规则的文档依据

- 厂商优先级文档（managed > flag > local > project > user；`--settings`
  与 managed 不受 `--setting-sources` 影响；deny 在任何层都优先于 allow）
  必须引用可核对的来源（官方文档优先；二、三手来源须标注），并与 P1／P2
  的日志观测逐项对应：flag 高于 project、deny 高于 allow、managed 缺席。
- 若官方文档与实测日志冲突，以实测日志为准并在报告中显式记录冲突。

## 6. 验收标准（1.2 关闭的充要条件）

1. P1 通过：有效配置转储通道成立，来源清单 + 生效值 + MCP 清单三项齐全。
2. P2 通过：来源屏蔽得证（起效层在 `--setting-sources ''` 下确实未加载），
   且 S1 阳性对照失效根因已定位（H1／H2／H3 之一有日志证据）。
3. P3 通过：最终 MCP 配置为空有日志证据，且与工具未分发区分陈述。
4. P4：覆盖规则文档依据与日志观测逐项对应，无未记录的冲突。
5. 核查报告（与本 spec 同 PR 提交）完整记录：被核查配置、二进制身份、探针脚本路径、
   原始日志摘要、每项探针的阳性对照、未覆盖项（若有）与措辞边界。
   任何一项不满足，1.2 保持部分证据，报告结论不得写“通过”。

## 7. 风险与回退

- `--debug-file` 日志可能不含合并配置（仅含请求／工具流水）：此时 P1
  通道不可用，1.2 不关闭；回退方案是继续寻找 CLI 暴露有效配置的其他
  非交互通道，不得用交互式 `/permissions` 的输出冒充 `-p` 运行的证据。
- `-p` 模式可能根本不加载项目设置：此时 S1 的“屏蔽”问题消失，转化为
  “项目设置在 -p 下不参与”的机制陈述，报告须按实测改写，不得沿用
  “来源被屏蔽”的旧措辞。
- 探针脚本只放 `scratch/`（按仓库惯例不提交）；核查报告提交
  `docs/verification/`；产品代码无改动时 PR 为纯文档 PR。
