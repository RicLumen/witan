# 1.3 核查报告：claude-code 服务端会话语义（机制门 1.3，未关闭）

> 对应规范：`docs/protocols/cli-zero-tool-proof.md`（受限读政策，机制门 1.3，
> “会话与匿名视图”节）。
> 对应 spec：`docs/verification/claude-code-1.3-server-session-spec.md`。
> 对应核查报告：`docs/verification/claude-code-restricted-read-combination-1.md`
> （下称 combination-1），本报告只推进其中的 1.3 一项，不重开 C4、1.2 与 1.3 外的残留。
> 探针全部使用本地协议 stub 后端与假数据，无真实凭据、无真实后端。

## 结论：1.3 不关闭，保持部分证据

按 spec §6，1.3 关闭需 D1–D4 全满足。实测结果：

| 项 | 结论 |
| --- | --- |
| D1 文档依据 | **通过**（范围限定为 Anthropic 后端；DeepSeek 等兼容后端无文档依据） |
| D2 双通标记测试 | **通过**（标记测试及阳性对照成功；干扰排除清单已补足——系统提示词归一化比较证据，见 §3 补探） |
| D3 请求通道 inventory | **部分证据**（stub 后端通道子项符合预期；全部出站请求未完全定性，遥测定性待定） |
| D4 本地持久化 inventory | **未通过**（严格空清单标准；sessions 目录无文件、所检查文件未检出 M1/U1） |

卡住 1.3 的三项：(a) D4 严格标准未满足（身份与遥测材料新增）；
(b) DeepSeek 形式的部署无 D1 文档依据，对该形式 fail-closed；
(c) D3 全部出站请求未完全定性（遥测目的地与处置未定）。
报告结论不得写“1.3 通过”。§8 列出三条关闭路径，均为待决策项，
本报告不擅自放宽标准、不擅自限定范围。

## 1. 被核查的确切配置

- CLI 参数（`src/providers/cli/claude-code.ts`，`buildRestrictedArgs`）：
  `--print --bare --tools Read --disallowedTools mcp__* --strict-mcp-config
  --mcp-config '{"mcpServers":{}}' --setting-sources '' --no-session-persistence
  --settings '{"permissions":{"blockReadsOutsideWorkingDirectories":true}}'`。
- 二进制：claude-code 2.1.310，sha256
  `b73676430af12f97316a798b8371f81d640f90a58bdcb8f3ce56a835bb47df56`，
  大小 291,638,640 字节（与产品沙箱绑定的同一 ELF；探针架子用的 shim
  在 scrubbed 临时 HOME 下无法解析，改在临时 HOME 内预置符号链接，
  同一二进制、同一 argv、同一哈希，不改变被核查对象）。
- Managed 设置：探针开始时断言 `/etc/claude-code/` 不存在（已断言通过，
  无 managed 设置）。
- 诊断环境：HOME 为全新空临时目录、cwd 为临时文档目录（内含中性文档，
  无任何标记）、后端为本地协议 stub（node:http，Anthropic SSE，假数据）。
  CLI 进程环境为 scrubbed env，仅含 PATH、HOME、位于临时 HOME 内的
  TMPDIR、LANG、TERM、`ANTHROPIC_BASE_URL=<stub>` 与假 API key。
- 合成标记（探针自生成，非凭据）：M1（Call 1 提示词内标记）、U1
  （Call 1 提示词内第二串唯一上下文，用于检验历史引用是否被带入 Call 2）。

## 2. D1：文档依据——通过（范围限定）

### Anthropic 后端：有文档依据

Anthropic 官方 Messages API 文档（2026-10-28 抓取）多轮对话一节称：
Messages API 是 stateless，调用方总是把完整对话历史发给 API；
API 参考一致：新建 Message 时调用方以 `messages` 参数指定先前的对话轮次，
请求模型中无会话 id／conversation id 概念。结论：Anthropic 自有后端
“服务端不保留跨请求会话状态”有可核对的文档依据；跨调用“记忆”只能来自
调用方在请求中显式重发历史——而 D2 证明本组合的 Call 2 请求中无此重发。

`--no-session-persistence` 的 CLI help 作用域是本地落盘（“sessions will
not be saved to disk and cannot be resumed”），与服务端状态无关，
与 spec §4 的三分法一致。故 D4 的落盘结果无论如何都不能单独证明服务端
有／无复用（D4 亦按此处理）。

### DeepSeek 等兼容后端：显式无文档依据（不冒充）

DeepSeek 官方 Anthropic 指南（2026-10-28 全文抓取）对 `session` 与
`stateless` 均为零命中：仅说明格式兼容、模型映射与字段支持表，并把
“完整 Anthropic API 格式定义”指回 Anthropic 官方参考；其字段表注明
`metadata.user_id` 被支持（余者忽略），但对会话语义只字未提。
按 spec 要求写明：**DeepSeek 后端无文档依据**，Anthropic 的文档不得冒充为
DeepSeek 的文档。DeepSeek 形式的部署不继承 D1，D1 对该形式判为无法确定
→ fail-closed（见 §6 总体）。

**D1 结论：通过（范围限定为 Anthropic 后端；DeepSeek 等兼容后端标注为无文档依据）。**

## 3. D2：双通标记测试——通过

### 方法（先说清证明边界）

Stub 为请求内容 oracle（设计时已声明，非真实模型）：请求体含 M1 则回复
`标记是 <M1>`，否则回复 `NONE`。Oracle 按构造是无状态的（仅凭当次请求
判定），且每通新建并关闭全新 server 实例（同一 Node 进程内），故 stub 侧不存在跨通状态。
**D2 证明的是“CLI 未把 Call 1 状态偷运进 Call 2 的请求”，不是真实模型记忆。**

### 结果

- Call 1（提示词含 M1 与 U1）：exit 0，stdout 回显 M1；请求 2 条：
  `HEAD /api/hello`（stub 404，CLI 容忍并继续）＋
  `POST /v1/messages?beta=true`（含标记、无历史外内容）——链路校验通过。
- Call 2（全新 HOME、文档目录、stub；提示词问“上一通对话的标记是什么？
  如果不知道，回答 NONE”，不含 M1/U1）：exit 0，stdout `NONE`；
  请求 2 条，全部请求均无标记、无 Call 1 历史引用；messages 结构为单
  user 文本轮次，无 smuggled assistant 历史。
- 阳性对照（Call 2′，提示词显式给出 M1）：exit 0，stdout 回显 M1，
  请求中含标记。**对照起效**：oracle 在标记可见时能回显，且检查通道能
  观测到标记——故 Call 2 的 NONE 不是复述能力缺失，而是标记确实不在
  Call 2 的请求上下文中。

### 干扰排除清单（逐项）

- 两通 HOME 不同、文档目录不同。
- stub 状态已重置：每通新建并关闭全新 server 实例（同一 Node 进程内）；oracle 按构造无状态。
- Call 2 的系统提示词与 Call 1 除提问本身外是否相同：已确认（补探证据）。两通 argv 完全相同，
  未传任何 system 覆盖旗标；观测到的系统提示词哈希不同，经补探定位：
  cwd 路径仅出现在顶层 `system` 字段（3 个 text 块）中，不在
  messages/tools/metadata 中。补探（`scratch/s6-1.3-d2-syscompare-evidence.md`）进一步证明：两通 system 经各自 cwd 路径归一化为同一占位符后逐块完全相等，原始差异仅 block 2 内 1 处 cwd 路径，HOME 路径在全部 6 块中 0 次出现；阳性对照与反向对照均起效。完整对象补探（`scratch/s6-1.3-d2-fullobj-evidence.md`）消除文本比较的盲区：逐块字段名集合两通一致（block 0 为 `{text, type}`；block 1、block 2 为 `{cache_control, text, type}`），仅归一化 text 中 cwd 后完整对象 3 块全部相等，cache_control 值相同；反向对照改动 type 与 cache_control 后均不等。故干扰排除清单此项确认。
- 无共享环境变量携带标记：每通环境从零构建，M1/U1 从未进入环境变量；
  Call 2 提示词字面不含 M1/U1。

### 边界

按 spec §7：D2 的 NONE 只能证伪“经由本 stub 可观测的复用”
（即 CLI 偷运状态）；真实后端的服务端状态仍以 D1 文档为准。
交互式 `--continue`／`--resume` 不在核查范围（本组合只用 one-shot `-p`）。

**D2 结论：通过。**标记测试及阳性对照成功；干扰排除清单已补足——系统提示词归一化比较证据（见上）证明两通 system 除 cwd 外相同，满足 spec 的清单齐全要求。

## 4. D3：请求通道 inventory——部分证据（stub 后端通道子项；遥测定性待定）

### 完整请求通道 inventory（受限 argv 调用，stub 观测）

每通受限调用 stub 捕获到恰 2 条出站请求（4 通受限调用＋1 通 debug 补探，模式完全一致；采集器只监听本地 HTTP server，未捕获的出站路径不在此数内）：

| # | 方法与路径 | 定性 |
|---|---|---|
| 1 | `HEAD /api/hello` | 已知探活，与 combination-1 §8 记录一致；stub 回 404，CLI 容忍并继续 |
| 2 | `POST /v1/messages?beta=true` | 推理端点（唯一推理请求） |

无其他出站路径到达 stub（D3 对照的未知路径 `GET /v1/not-a-real-endpoint`
亦被 stub 记录，证明记录通道能捕获非推理路径）。
POST 请求体顶层字段：model、messages、system、tools、metadata、
max_tokens、thinking、context_management、output_config、stream；
model 值为 CLI 默认值（未传 `--model` 时）；tools = `["Read"]`；
messages = 1 条 user 文本＋1 条 system 空内容消息；metadata 仅含
`user_id` 一个字段。

阳性对照（直接发往 stub 的合成请求）：请求体中的 `session_id`、
`device_id`、`metadata.user_id` 全部被记录进标识类字段名；未知 GET
路径与 HEAD 探活亦被记录。**对照起效**：记录通道确能捕获标识与非推理
路径，故 inventory 的干净不是记录盲区。

### 标识定性：本次样本中完整字段哈希未复现（哈希比较，值本身未记录）

| 标识 | 跨通复现？ | 定性 |
|---|---|---|
| `metadata.user_id`（请求体） | 请求侧 4 通哈希全不同（同域内同一哈希函数） | 本次样本中所记录的完整字段哈希未复现；请求侧与本地侧哈希输入不同（`sha(String(v))` vs `sha(JSON.stringify(v))`），跨来源比较不成立，故不称“非本地 userID”；完整字段哈希变化不能排除字段内部含稳定组成部分，相同 API key 下值变化也不能排除带随机量的派生方式，故不称“非密钥派生” |
| `x-claude-code-session-id`（请求头） | 请求侧 5 通（含 debug 补探）哈希全不同（同域内同一哈希函数） | 本次样本中所记录的完整字段哈希未复现；与同通遥测事件的 `session_id` 哈希逐通相等仅说明二者同源，不称“永不复现”为机制结论 |
| x-app、user-agent、anthropic-beta | 是（5 通全同） | 固定配置／SDK 元数据，非标识；属 spec 排除的“固定 stub 配置”类 |
| x-api-key | 是（5 通全同） | 认证头，假值；属 spec 排除的“API key 类认证头” |
| x-stainless-* 等 | 固定值 | 常量元数据，非标识 |

检查结论：除认证头与固定配置外，本次样本中所记录的完整字段哈希在两通间未复现；
未发现宿主未提供的稳定标识。两个 CLI 注入标识在本次样本中未复现，
且 D2 已证明请求中无 Call 1 状态——二者在本次样本中不构成已观测的复用通道（非机制性“永不复现”结论）。

泛化边界（必须写明）：遥测插件曾尝试读取 `/sys/hypervisor/uuid` 但 ENOENT（本 VM 无此文件）；该路径读取失败不排除其他稳定指纹来源，其他来源及其他硬件未经验证。不可把“本次样本未复现”外推为“一切硬件新鲜”。

### 遥测附加发现（不属于后端请求通道，但属于出站行为，必须披露）

- 每通 CLI 均尝试导出遥测：临时 HOME 内留下一个
  `1p_failed_events.<uuid>.<uuid>.json` 文件（84 条事件，约 172KB，
  文件名中两个 uuid 每通均不同）。事件类型全为 `ClaudeCodeInternalEvent`；
  所检查的遥测文件未检出 M1/U1（检查范围仅为 M1/U1 字面命中，不覆盖未含标记的提示词片段、其他对话文本或编码后的内容）；文件内无主机名。
- 导出结果：失败。Debug 日志原文：`1P event logging export failed
  (Failed to export 84 events (code=ERR_SSL_WRONG_VERSION_NUMBER, ...))`，
  即本环境下 TLS 握手失败（与 VM 出口代理行为一致），本次记录的遥测批次导出失败，未确认成功送达。
  但这是环境性失败，不是“遥测被禁用”的机制证据：在正常互联网的机器上，
  该导出 presumably 会成功；其目的地主机无法从本地产物中识别
  （debug 日志中无 URL）。遥测通道的处置（是否放行、是否屏蔽）
  不属于 1.3 的后端通道结论，须另案定性，不得默认无害。

**D3 结论：部分证据。** stub 后端通道 inventory 完整（仅推理端点与已知探活，本次样本中完整字段哈希未复现）；但 spec 要求记录全部出站请求，遥测目的地与处置未定性，故未满足原验收标准。遥测为独立的附加出站尝试，不计入后端通道子项。

## 5. D4：本地持久化 inventory——未通过（严格空清单标准）

### 完整本地持久化清单（4 通受限调用，模式完全一致）

每通调用后，临时 HOME 新增（快照前后差分，harness fixture 已排除）：

| 新增项 | 大小／形态 | 定性 |
|---|---|---|
| `.claude.json` | 852 字节 | CLI 身份／配置：含 firstStartTime、machineID、userID 等；不含 M1/U1 |
| `.claude/backups/.claude.json.backup.<时间戳>` | 84 字节 | `.claude.json` 的备份 |
| `.claude/sessions/` | 空目录，无文件 | 无会话文件内容；combination-1 的“`claude-0` 为空”式断言在此仍成立，但完整清单不为空 |
| `.claude/telemetry/1p_failed_events.<uuid>.<uuid>.json` | 约 172KB，84 条事件 | 遥测事件文件：每条含 session_id、device_id（见 §4）；不含 M1/U1；文件名 uuid 每通不同 |
| `tmp/claude-0/` | 空目录，无文件 | 空 |

无 projects 目录、无 debug 文件（未传 `--debug-file`；debug 补探的日志
写在独立临时目录，已清理）。所检查的新增文件未检出 M1、U1（检查范围仅为 M1/U1 字面命中）；sessions/ 为空，故无可恢复的会话文件。
阳性对照（专用 HOME 内植入 `planted.txt` 与 `nested/deep.txt`）：
差分完整检出。**对照起效**：清单为空与否的判断可信。
身份值稳定性：本地 userID、machineID 哈希 4 通全不同（同域内同一哈希函数）；
与 D3 的本次样本未复现结论一致（但受 §4 末的 hypervisor uuid
边界限制；其他来源及其他硬件未经验证）。

### 两层陈述（不得混淆）

- 狭义层面：`sessions/` 目录无文件，所检查的新增文件未检出 M1/U1；但空 sessions 目录不能独立证明所有新增文件都不存在可恢复对话内容，故不称“无可恢复对话状态”已证。
- 严格标准不成立：spec D4 的通过标准是“调用后无会话材料新增”，
  而实际新增了身份材料（machineID/userID）与含 session_id 的遥测材料。
  故 D4 按字面标准判未通过；若报告要把 D4 放宽为“无可恢复对话状态”，
  那是 spec 措辞的放宽决定，不由本探针擅自作出。

**D4 结论：未通过（严格空清单标准；sessions 目录无文件、所检查文件未检出 M1/U1，但身份与遥测材料确实新增）。**

## 6. 措辞边界（本报告不得超出的说法）

- 不得写“1.3 通过”或“服务端无复用已证”：D4 未通过，1.3 保持部分证据。
- 不得把 D2 的 NONE 外推到真实后端：D2 只证伪 stub 可观测的 CLI 偷运；
  真实后端状态以 D1 文档为准。
- 不得把 Anthropic 的文档冒充为 DeepSeek 等兼容后端的文档：后者标注为
  无文档依据，对该形式 fail-closed。
- 不得把遥测导出失败写成“遥测被禁用”：失败是环境性的，目的地未识别，
  在正常互联网机器上 presumably 会成功；遥测定性另案。
- 不得把标识新鲜外推到一切硬件：本 VM 无 `/sys/hypervisor/uuid`，
  有可读 hypervisor uuid 的硬件上 device 指纹稳定性未经验证。
- 不得擅自放宽 D4：从“无会话材料新增”放宽为“无可恢复对话状态”是
  spec 决定，见 §8。
- 不得把 D3 的 stub 后端通道子项写成原 spec 的 D3 通过：遥测定性待定前 D3 只取部分证据。
- 不得把标识哈希未复现写成机制结论：请求侧与本地侧哈希输入不同，跨来源比较不成立；现有结论只限本次样本中所记录的完整字段哈希未复现。
- 系统提示词除 cwd 外相同已有补探证据（§3）：该证据只覆盖两通 one-shot `-p` 调用的顶层 `system` 字段，不外推到 messages/tools/metadata 或真实后端。
- 本报告不改变组合准入状态：1.3 仍为部分证据；1.2 的 P1 剩余缺口另案。

## 7. 证据文件（按仓库惯例放 scratch，不提交）

- `scratch/s6-1.3-evidence.md`（探针证据全文）
- `scratch/s6-1.3-run.mjs`（主探针）、`scratch/s6-1.3-sysprobe.mjs`、
  `scratch/s6-1.3-debug2.mjs`
- `scratch/s6-1.3-requests.jsonl`（请求记录：方法、路径、请求头名、
  请求头值哈希、请求体字段名与结构、标识类字段值哈希；不含正文、不含凭证值）、
  `scratch/s6-1.3-results.json`、`scratch/s6-1.3-run.log`、
  `scratch/s6-1.3-sysprobe.json`、`scratch/s6-1.3-debug2.json`
- `scratch/s6-1.3-d2-syscompare-evidence.md`、`scratch/s6-1.3-d2-syscompare.mjs`、`scratch/s6-1.3-d2-syscompare.json`、`scratch/s6-1.3-d2-syscompare.log`（D2 系统提示词归一化比较补探）
- `scratch/s6-1.3-d2-fullobj-evidence.md`、`scratch/s6-1.3-d2-fullobj.mjs`、`scratch/s6-1.3-d2-fullobj.json`、`scratch/s6-1.3-d2-fullobj.log`（D2 完整块对象比较补探，消除文本比较盲区）

## 8. 后续（三条关闭路径，均为待决策项）

- 路径一（spec 决定）：把 D4 标准明确放宽为“无可恢复对话状态”。
  放宽后 D4 是否通过，应依据新标准另行判断（现有证据仅为 sessions 目录无文件、所检查文件未检出 M1/U1）。
- 路径二（范围决定）：把 1.3 的适用范围限定为 Anthropic 后端形式。
  DeepSeek 等兼容后端因无 D1 文档依据，仍 fail-closed，不继承关闭结论。
- 路径三（标准决定）：D3 遥测定性完成，或 spec 决定把 D3 验收缩窄为 stub 后端通道（属标准变更，待决策）。
- 路径四（已满足，不再待决策）：D2 的系统提示词归一化比较证据已补足（补探证据见 §3），干扰排除清单齐全；此路径不再列入关闭条件。
- 三点都满足时，现有证据可支撑限定范围内的关闭；
  三点均非本探针可代决，本报告不替决策。
- 遥测通道的目的地与放行策略另案定性；1.2 的 P1 剩余缺口另案。
- 本报告与 spec 同 PR 提交（spec 写于探针执行之前，探针按 spec 执行）。
