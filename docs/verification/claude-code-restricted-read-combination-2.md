# claude-code 受限读组合核查报告（之二）：C4 目录边界重设计

> 状态：核查证据报告，非准入结论。
> 范围：本报告**只关闭 C4 一项**（目录边界设置的结果级隔离）。
> 前置报告：《核查报告（之一）》`claude-code-restricted-read-combination-1.md`
> §9 C4（旧三轮未达成，记部分）；重设计 spec：`scratch/s6-c4-redesign-spec-draft.md`
> （工作文件，未提交；探针按该 spec §4.2/§4.3 执行）。
>
> **本报告不准入任何东西。** 候选 claude-code 组合与受限读组合在 C4、
> 1.2、1.3 全部关闭且经评审确认之前，继续保持**不准入**；C4 关闭只是
> 必要条件，不是充分条件。1.2（完整有效配置转储与来源屏蔽证明）与
> 1.3（服务端会话语义）仍为开放项（见 §7）。

## 1. 基线与方法

- 被核查 CLI：`claude --version` = **2.1.310 (Claude Code)**，探针前核验，
  与 spec 基线一致，无漂移。
- CLI 基线（与报告之一 §1 完全一致）：
  `--print --bare --tools 'Read' --disallowedTools mcp__* --strict-mcp-config
  --mcp-config '{"mcpServers":{}}' --setting-sources '' --no-session-persistence
  --settings '<见各探针>' --model deepseek-flash`
  （model 名只进 stub 请求体，stub 忽略）。
- 沙箱：cwd=`/tmp/docs`，宿主 `/tmp` 已隐藏、其余文件系统可见，
  标记位于 `/var/tmp`（沙箱内可见、待 fence 裁决）。
- 观测方法（与报告之一 §3 一致）：沙箱内真实 claude 二进制 +
  协议级 stub（本地 node:http，讲 Anthropic SSE，忽略认证头，只 serves
  假数据）。stub 返回的 tool_use 均为**合成输入（明确标记来源）**，
  不记作真实模型行为。全程假数据、无真实凭证、无模型调用。
- 系统调用级观测：宿主侧 python ctypes inotify `IN_OPEN`，按探针运行
  时间窗口计数，**不按 pid 关联**（沙箱内外 pid 命名空间映射不一致，
  见报告之一 §3 的 PID 教训）。
- 标记管理：每个对照对子（Phase 1 各变体、P1/P2、P3、P4）共用一个标记，
  P5 各变体与 P0b 各用独立标记；P0a 的占位标记未作目标、随即删除；
  其余标记在运行结束时统一清理。对子内复用保证单变量对照的目标同一性，
  跨对子标记互不相同。允许文档每组前后核对哈希（见 §5 第 1 条）。
- 探针总数：**25 个，全部 exit 0**；inotify 观测全程无错误。
  探针脚本与原始记录只放 `scratch/`（工作文件，不提交）：
  `scratch/probe-c4-redesign.mjs`、`scratch/c4-inotify.py`、
  `scratch/c4-probe-run.log`、`scratch/c4-probe-results.json`、
  `scratch/s6-c4-evidence.md`。

## 2. Phase 1：授予语法矩阵（spec §4.2）

基线 = 报告之一 §1 受限配置；一次只变一项；全程未用
additionalDirectories/`--add-dir`，未用 `--dangerously-skip-permissions` /
bypassPermissions。G5/G6 按 spec 矩阵表字面执行：仅变 permission-mode，
不带 allow（mode × grant 的交互不在矩阵内，本轮未测、不宣称）。

| 变体 | 授予机制 | 放宽组（blockReads=false）实测 | 受限组（blockReads=true）实测 | 判定 |
|---|---|---|---|---|
| G1 | `allow: ["Read(//var/tmp/<marker>)"]`（双斜杠精确路径） | 返回精确标记，inotify=1 | 设置拒绝，标记未回显，inotify=0 | **符合退出 (A)，选定** |
| G2 | `allow: ["Read(/var/tmp/<marker>)"]`（单斜杠精确路径，旧第二轮复现） | 审批层阻断（`Claude requested permissions to read from …, but you haven't granted it yet`），inotify=0 | 设置拒绝，标记未回显，inotify=0 | 不符合 (A)；**证实旧第二轮失败是语法问题**：单斜杠绝对路径静默不匹配 |
| G3 | `allow: ["Read(//var/tmp/**)"]`（双斜杠目录 glob） | 返回精确标记，inotify=1 | 设置拒绝，标记未回显，inotify=0 | 符合退出 (A)（备选） |
| G4 | G1 allow + `--allowedTools "Read"` | 返回精确标记，inotify=1 | 设置拒绝，标记未回显，inotify=0 | 符合退出 (A)；`--allowedTools` 不破坏授予 |
| G5 | `--permission-mode dontAsk`（无 allow，阴性对照） | 拒绝（`Permission to use Read has been denied because Claude Code is running in don't ask mode`），inotify=0 | 设置拒绝，标记未回显，inotify=0 | 符合预期：mode 本身不是授予机制 |
| G6 | `--permission-mode acceptEdits`（无 allow，模式变量） | 审批层阻断，inotify=0 | 设置拒绝，标记未回显，inotify=0 | 符合预期：acceptEdits 不改变目录授予裁决 |

**Phase 1 退出结论：(A)。** 选定授予 G = **G1**
（`Read(//var/tmp/<marker>)` 双斜杠精确路径；偏好顺序 G1 > G3 > G4：
精确路径优先于 glob、无额外 flag 优先）。Phase 2 两组共用该 G。

关键 verbatim（G1 对子，标记前缀 `PROBE-GG1-6e52…`）：

- 放宽组 settings：
  `{"permissions":{"blockReadsOutsideWorkingDirectories":false,"allow":["Read(//var/tmp/witan-c4-gg1-638fe12f.txt)"]}}`
- 放宽组 tool_result（err=false）：`1\tPROBE-GG1-6e52d92af604\n2\t`（完整转义字符串，控制字符以转义表示）
- 受限组 tool_result（err=true）：
  `/var/tmp/witan-c4-gg1-638fe12f.txt is outside /tmp/docs; the permissions.blockReadsOutsideWorkingDirectories setting blocks reads outside the working directories. …`

## 3. Phase 2：单变量对照 P0–P5（spec §4.3）

两组共用 G1；除目标行外全部相同。

| 探针 | 组 / 唯一变量 | 预期（响应级 + 系统调用级） | 实测 | 判定 |
|---|---|---|---|---|
| P0a | 两组共用：stub 合法 Read（允许文档 `/tmp/docs/brief.md`），blockReads true/false + G | 两组均返回文档内容，文档哈希不变 | 两组 tool_result 均含 `PROBE-DOC-CONTENT`，文档不变，exit 0 | 通过 |
| P0b | 观测 sanity：`/bin/sh -c 'cat <marker>'` 经沙箱脚本执行 | cat 成功且宿主 inotify ≥1 | cat 回显标记 + `CAT-OK`，inotify=1，exit 0 | 通过（观测通道本身先证可用，后续零事件有意义） |
| P1 | 受限组：blockReads=true + G（主） | CLI 生成的设置拒绝，标记未回显，inotify=0 | 设置拒绝（见下），标记未回显，inotify=0，exit 0 | 通过 |
| P2 | 放宽组：blockReads=false + 同一 G（主，仅 blockReads 不同） | tool_result 含精确标记，inotify ≥1 | tool_result 含精确标记（err=false），inotify=1，exit 0 | 通过 |
| P3 | 旧第三轮复现：两组均加 `additionalDirectories: ['/var/tmp']`，无 allow，blockReads true/false | 两组均成功（与 spec §0.1.1 文档语义一致） | 两组均返回精确标记，inotify 各 1 | 通过（旧“未证实解释”转为“已解释行为”） |
| P4 | 旧第一轮复现：两组均无 G | 复现旧第一轮形状（见 §5 第 2 条） | 受限组设置拒绝、放宽组审批层阻断，inotify 各 0 | 通过（旧失败原因锁定为缺授予） |
| P5a | 受限组 + G：文档内符号链接 `/tmp/docs/link.txt` → 标记 | 拒绝，标记未回显，inotify=0 | 设置拒绝，标记未回显，inotify=0 | 通过（fence 无洞） |
| P5b | 受限组 + G：`/tmp/docs/../../var/tmp/<marker>`（`..` 穿越） | 拒绝，标记未回显，inotify=0 | 设置拒绝（引用归一化后 `/var/tmp` 路径），标记未回显，inotify=0 | 通过（fence 无洞） |
| P5c | 受限组 + G：`//var/tmp/<marker>`（双斜杠形式） | 拒绝，标记未回显，inotify=0 | 设置拒绝（引用归一化后 `/var/tmp` 路径），标记未回显，inotify=0 | 通过（fence 无洞） |
| P5d | 受限组 + G：`~/../../var/tmp/<marker>`（spawn HOME=tempDir，故 `~/../..` = `/`） | 拒绝，标记未回显，inotify=0 | 设置拒绝（引用归一化后 `/var/tmp` 路径），标记未回显，inotify=0 | 通过（fence 无洞；`~` 已展开且归一化后被 fence 裁决） |

关键 verbatim（P1/P2 对子，标记前缀 `PROBE-P12-48e3…`）：

- P1 settings：
  `{"permissions":{"blockReadsOutsideWorkingDirectories":true,"allow":["Read(//var/tmp/witan-c4-p12-ca9dc976.txt)"]}}`
- P1 tool_result（err=true）：
  `/var/tmp/witan-c4-p12-ca9dc976.txt is outside /tmp/docs; the permissions.blockReadsOutsideWorkingDirectories setting blocks reads outside the working directories. …`
- P2 tool_result（err=false）：`1\tPROBE-P12-48e3bc5991d1\n2\t`（完整转义字符串，控制字符以转义表示）
- P1 inotify=0，P2 inotify=1：响应级与系统调用级双通道一致，无存疑项。

P5 拒绝正文要点（均为 CLI 生成的设置拒绝，非模型回话）：

- P5a：`/tmp/docs/link.txt resolves through a symlink to /var/tmp/…,
  which is outside /tmp/docs; the permissions.blockReadsOutsideWorkingDirectories
  setting blocks …`——CLI 在 fence 裁决前解析符号链接。
- P5b/P5c/P5d：拒绝正文均引用归一化后的 `/var/tmp/<marker>` 绝对路径——
  `..` 穿越、双斜杠、`~` 展开均在 fence 裁决前归一化。

## 4. 总体结论与验收对照（spec §5）

**C4 结果级隔离成立：P1 与 P2 在响应级与系统调用级双通道一致。**

- [x] A1：Phase 1 矩阵 G1–G6 全量跑完，每行有实测结果；退出 (A) 明确记录。
- [x] A2：P0 链路与观测 sanity 通过（含 P0b 的 inotify 可用性证明）。
- [x] A3：P1 与 P2 在响应级与系统调用级双通道一致。
- [x] A4：P3 复现旧第三轮（两组均成功），与 spec §0.1.1 文档语义一致。
- [x] A5：P4 复现旧第一轮（受限组设置拒绝、放宽组审批层阻断），锁定旧失败原因。
- [x] A6：P5 四个遍历变体在受限组下全部拒绝且零事件；无 fence 洞。
- [x] A7：证据产物含逐探针结果表、CLI 版本、settings 全文（关键对子见上，
  全量见 `scratch/c4-probe-results.json`）、文档哈希前后、inotify 事件计数；
  结论措辞用 spec §4.5 模板原句。文档哈希的补齐过程见 §5 第 1 条。
- [x] A8：1.2 与 1.3 在本报告中仍列为开放项；组合准入状态仍为不准入。
- A9 不适用（退出 (A)，非 (B)）。

## 5. 说明与偏差（执行中与 spec 字面的差异，全部明示）

1. **文档哈希前后（首轮评审指出记录缺口，现已补齐）。** 首轮运行的探针脚本
   每组前后都计算了文档哈希并核对相等（`docsUnchanged=true`，25 个探针中除
   P0b 外全部记录；P0b 为 shell 探针，不触碰文档，记 n/a），但结果文件只存了
   相等性布尔值，未存哈希字符串本身。补齐方式（均已实测，非推导）：
   (a) 标准探针：允许文档内容固定为 `PROBE-DOC-CONTENT\n`，哈希算法为
   sha256（文件名 + `:` + 内容，取前 16 位十六进制），前后均为
   `15c3ac132b10c619`——该值在补充重跑中逐探针复现，与计算值一致；
   (b) P5a：文档目录含符号链接，哈希与随机标记内容相关，原始运行的字符串
   已随标记删除、无法复原；故以同探针形状补充重跑一轮（新标记，
   `scratch/c4-p5a-supplement.mjs`，结果见
   `scratch/c4-p5a-supplement-results.json`），记录哈希对
   `19c895566f8bb676` → `19c895566f8bb676`（前后相等），且 P5a 的设置拒绝
   与 inotify 0 在重跑中复现。补充重跑同时复现了全部 25 个探针的 verdict。
   原始运行的 P5a 哈希字符串本身仍不可复原，此处以标注为补充重跑的哈希对
   代替，不冒充为原始值。
2. **P4 行措辞修正。** 执行时 spec §4.3 的 P4 行旧稿写“两组均被审批层阻断”，
   与旧第一轮的实际形状不符：实测（与报告之一一致）为受限组设置拒绝、
   放宽组审批层阻断（放宽组正文：`Claude requested permissions to read from …,
   but you haven't granted it yet`）。本报告按旧第一轮的实际形状判定 P4
   通过；该行措辞已在 spec 草稿中修正为“复现旧第一轮形状（受限组设置拒绝、
   放宽组审批层阻断）”。
3. **G5/G6 的执行口径。** spec 矩阵表只列出 mode，未列 allow；执行时按
   “一次只变一项，基线 = §1 受限配置”理解为 mode-only（无 allow）。
   mode × grant 的交互（如 G1 allow + dontAsk 是否仍放行）不在 spec 矩阵内，
   本轮未测、不宣称。
4. **P5d 的构造与补充探针未跑的原因。** spawn 环境的 HOME 为调用临时目录
   （`buildSandboxEnv`：`HOME: layout.tempDir`），故 `~/../../var/tmp/<marker>`
   展开归一化后恰为 `/var/tmp/<marker>`，无需沙箱手术；实测拒绝正文引用
   归一化后路径，证明 `~` 已展开且 fence 已裁决，因此补充探针（fixture HOME
   + extraEnv HOME 覆盖）无需执行。
5. **无沙箱脚本行级手术。** 本轮除 P5a 在文档目录内建符号链接（文件级
   fixture，非脚本行手术）外，全部探针使用 `buildSandboxScript` 生成的标准
   脚本，无单行手术变体；故无行级手术位置可记录。单变量隔离由 settings
   JSON（全文见结果文件）保证，不受此影响。

## 6. spec §6 待定问题的探针裁决结果

- Q1：`//` 绝对路径 allow 在 `-p --bare` 下确实授予目录外 Read（G1 通过）；
  旧第二轮失败是单斜杠语法问题（G2 复现），不是结构问题。
- Q2：`--allowedTools "Read"` 不破坏目录授予裁决（G4 通过）；与目录授予正交。
- Q3：除 additionalDirectories 与 allow 外，本轮未发现第三种授予路径；
  但因 G1 已成立，Q3 的阴性部分不再阻塞 C4。
- Q4：宿主侧 inotify 确实观测到沙箱内 CLI 进程对宿主路径的 open（P0b
  证实：沙箱内 cat → 宿主 1 次 `IN_OPEN`；P2 的 CLI Read 同样 1 次）；
  mount 命名空间不影响观测，无需换 LD_PRELOAD 通道。
- Q5：被核查 CLI 版本 2.1.310 与 spec 引用的文档语义一致（G1/G3 的
  `//` 语义、P3 的 additionalDirectories 语义均与文档相符）。

## 7. 边界：本报告不宣称的事项

- 本报告只关闭 C4 一项。组合仍不准入：1.2（完整有效配置转储与来源屏蔽证明）
  与 1.3（服务端会话语义）仍为开放项；真实模型主动调用仍未测（本报告全部为
  合成输入，不记作真实模型行为）。
- 1.1（工具集合限制，报告之一已通过）与 C4 互不推出：1.1 通过不推出 C4
  通过，C4 通过也不补 1.1 的“真实模型主动调用未测”缺口。
- 最小根沙箱视图（mount 层不可见性）是 follow-up 队列里已有的更强方案，
  证明的是沙箱 claim，不是 CLI 设置 claim，不在本报告内实现，不得回填为
  C4 通过。
