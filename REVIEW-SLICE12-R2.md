# Witan slice1 / slice2 第二轮复核

复核日期：2026-10-19。基线：`main` / `5d0d7dd`，已含 v0.3.0。

**首轮 27 项：17 项通过，10 项未完全关闭（按原分级：5 P1、5 P2）；另发现 1 项 P1、1 项 P2。全量测试和类型检查通过，但不能据此认定首轮问题已全部关闭。**

## 验证范围和基线

先阅读 `REVIEW.md`、`REVIEW-MCP.md`，再阅读本次指定的 deliberation、providers、config、utils、MCP 和 CLI 路径；对比 slice2 修复提交 `759ba15` 至当前基线的共享文件差异。未评审 `src/consensus/` 内部实现，也未把执行器/TUI 的 deferred 工作列为缺陷。

实际运行：

- `./node_modules/.bin/vitest run`：**5 个文件、158 项全部通过**；其中 118 项来自仓库四个 `src/*.test.ts`，40 项来自进入工作区时已经存在的未跟踪文件 `.review-slice12-r2.test.ts`，后者保持原样。
- `./node_modules/.bin/tsc`：**通过，退出码 0**，生成物内容无差异。
- 在 `/tmp/witan-slice12-r2.hHRUlP/` 增补独立 harness：使用真实已安装 OpenAI SDK 加 `fetch` 替身、内核请求捕获、实际 `dist/cli.js mcp` 进程和受控 Python CLI 替身，验证重试、报文、EOF/信号、进程树及 CLI 参数；未调用真实模型或付费服务，存活的受控子进程已显式清理。
- 主要证据日志：该目录的 `vitest-full.log`、`tsc.log`、`direct-checks.log`、`process-checks.log`、`final-checks.log`；进程复现由 Python 驱动，未将本环境 Node 子进程驱动异常计为产品缺陷。

表中“未通过”表示原问题仅修了一部分；已经消失的旧复现与仍能触发的残余路径分别说明。关于 CLI 能力边界，只验证参数、目录和声明，未声称观察到真实模型越权。

## 首轮逐项结论

### Slice1：R01～R20

| 原编号 | 结论（一项一句） |
| --- | --- |
| R01 | **未通过 / P1**：危险 bypass 参数和共享 cwd 已移除，但 Claude 仍只有 `--print`、两种 CLI 仍保留工具/宿主上下文通道，空目录不能兑现决策前的能力及会话隔离。 |
| R02 | **通过**：三轮完整请求捕获证明盲答无对手文本，后续请求仅含上一轮其他参与者的唯一标记，无自己的原文和更早轮次历史。 |
| R03 | **通过**：预检成功后抛 429、单个参与者中途失败及三个后处理角色分别失败，均保留轮次并返回 partial/blocked，慢同行会被等待，不再因首个拒绝而失管。 |
| R04 | **通过**：分别使 summarizer/verifier/decider 预检不可用，得到标明实际人选的总结 fallback、显式 skipped 核验和零生成调用的 blocked。 |
| R05 | **通过**：无 key 的 OpenAI-compatible、Gemini 与随后合法 mock 一起解析，前两者返回 no_auth，mock 仍可用且构造不抛错。 |
| R06 | **未通过 / P1**：原单参与者 rpd=1 的六次调用已受限，但 SDK/外层重试仍绕过账本，并发还能突破单场总预算，同账户的不同 participant 仍不共享配额。 |
| R07 | **通过**：总结提出删除数据、核验反对、决策明确拒绝时，最终 actionItems 为空且不再取总结草稿。 |
| R08 | **未通过 / P1**：否定句、high/low 干扰、长结论及原文保留已正确，但缺结论或错误类型的 issues/dissent 仍被静默默认，整场可返回 completed。 |
| R09 | **通过**：工厂创建带 base_url 的 Gemini provider 立即明确拒绝，未再静默发向默认地址，符合首轮允许收缩支持范围的修复方案。 |
| R10 | **未通过 / P1**：已实测默认期限为 600000ms、预检成功会清理计时器且会升级 SIGKILL，但超时只杀直接子进程，受控孙进程仍存活。 |
| R11 | **通过**：真实 CLI 替身关闭 stdin 后接收 8MiB 输入，EPIPE 被转成调用拒绝，宿主进程继续运行。 |
| R12 | **通过（有限伪匿名）**：三参与者受控随机序列证明每轮每接收方重新映射标签，提示词禁止自报身份且源码明确后处理保留真实 ID、正文风格不保证强匿名。 |
| R13 | **通过**：无默认文件、有显式文件及环境变量缺失三条路径均实际验证，分别展开为变量值或空串，不再保留字面量占位符。 |
| R14 | **通过**：显式不存在的配置路径在 loader 和实际 CLI 均立即报错，不再回退到默认参与者。 |
| R15 | **未通过 / P2**：validateConfig 能拒绝非法轮数/重复 ID，但公开 deliberate 仍接受零轮和重复 ID，版本/transport 未严格验证，CLI 仍用 parseInt 接受非法数字前缀。 |
| R16 | **通过**：实际 CLI 不传 --rounds 保留配置的一轮、显式值能够覆盖，converge_early 已从公开配置类型及默认配置移除。 |
| R17 | **通过（预检证据范围已明示）**：受控 CLI 仅通过 --version 时返回登录/配额未验证说明，Gemini 仅发 models-list 而不生成，doctor 也明确预检不保证运行期能力。 |
| R18 | **未通过 / P2**：仅聊天端点的 /models 404 已放行，但真实 SDK 收到枚举权限 403 时仍判不可用，即使同一端点 chat 成功。 |
| R19 | **通过**：anthropic-api 和 gemini-cli 均在工厂明确拒绝，未再伪装成已支持的 OpenAI transport。 |
| R20 | **未通过 / P2**：原非法数组成员已全部丢弃并报告错误，但缺失/null 行动列表及缺失或非法 detail/verification 仍被视为合法空值。 |

### Slice2：R01～R07

| 原编号 | 结论（一项一句） |
| --- | --- |
| R01 | **通过**：暂停并使一个 job 超时，再完成 105 个其他 job，原 job 始终可查，放行后保留真实结果，完成缓存回落到 100。 |
| R02 | **通过（同一 participant）**：按原 rpm=1/rpd=1 启动两个并发和一个后续 job，参与者仅调用一次，状态为 completed/blocked/blocked，三个 job 的 callsMade 独立为 4/0/0。 |
| R03 | **未通过 / P1**：实际 EOF、SIGINT、SIGTERM 均能在关闭后继续启动后处理 CLI，并在服务约 8 秒退出后遗留子进程，挂起的 --version 也未受管。 |
| R04 | **未通过 / P2**：原 null 行崩溃、错误版本及非法 JSON 已正确转换为协议错误且后续 ping 正常，但显式 null ID 被静默当通知、非整数 ID 也被接受。 |
| R05 | **通过**：原 150 个同时挂起的任务现在只接纳 10 个并拒绝 140 个，超时任务也占活动容量，完成时会清理至完成缓存上限。 |
| R06 | **未通过 / P2**：原非法 effort、复合字段和超大时长均同步拒绝，但 deliberation_status 仍强制 String(job_id)，实测传 `[真实ID]` 也成功查询。 |
| R07 | **通过**：无 ID 的 ping、tools/list、tools/call 和未知通知均不产生响应，分发前直接返回而不启动工具，id=0 请求正常响应（非法 null ID 归 R04）。 |

## 未关闭的首轮问题：P1

### Slice1 R01：CLI 的能力和会话边界仍不成立

位置：[src/providers/cli/claude-code.ts:15](/home/hatch/workspace/witan/src/providers/cli/claude-code.ts:15)、[src/providers/cli/codex.ts:20](/home/hatch/workspace/witan/src/providers/cli/codex.ts:20)、[src/providers/cli/base.ts:68](/home/hatch/workspace/witan/src/providers/cli/base.ts:68) 和 [创建目录处:81](/home/hatch/workspace/witan/src/providers/cli/base.ts:81)。

复现：像首轮的子进程参数断言一样，实例化 Codex/Claude provider 并检查 `buildArgs()`、`cwd` 和能力声明；目录确实各不相同，Codex 有 read-only，Claude 却只有 `['--print']`，没有禁用内建工具、MCP 工具或用户级配置的参数，两者均声明 `toolPolicy: 'sandboxed'`。修改 cwd 不限制绝对路径读取，也没有隔离 HOME 下的配置和会话产物；Codex 的只读 shell 沙箱亦不能单独证明其他工具和会话文件被隔离。

因此修复关闭了“默认 bypass + 同一 cwd”，尚未关闭“研讨角色仍可经工具访问共享环境”。尤其 README 将所有 CLI 概括成“只读沙箱”与 Claude 实现不符。这里只判断缺少强制边界，未运行真实模型制造越权行为。Claude 的官方说明也把 `--print` 与工具约束区分，禁用内建工具需要 `--tools ""`，MCP 工具须另外限制：[CLI reference](https://code.claude.com/docs/en/cli-reference#cli-flags)。

修复建议：按支持的 CLI 版本显式关闭内建/MCP 工具和会话上下文加载，或提供同时约束读、写和其他工具的独立运行环境；不能兑现的 transport 应在研讨预检明确拒绝。以受控工具读写和跨会话读取测试验收，不能只断言 cwd 不同。

### Slice1 R06：配额只包住逻辑 chat，没有包住实际请求

位置：[src/deliberation/scheduler.ts:80](/home/hatch/workspace/witan/src/deliberation/scheduler.ts:80)、[src/providers/api/openai-compatible.ts:35](/home/hatch/workspace/witan/src/providers/api/openai-compatible.ts:35)、[重试调用处:46](/home/hatch/workspace/witan/src/providers/api/openai-compatible.ts:46)、[src/utils/retry.ts:31](/home/hatch/workspace/witan/src/utils/retry.ts:31)。Gemini 和 CLI 的外层重试也在 scheduler 之内。

复现与实测：

1. 原单一参与者兼任所有角色、三轮、rpm=1/rpd=1：现在只调用一次后 blocked，旧的六连发已修复。
2. 给真实 OpenAI SDK 注入 fetch 替身：前两次返回 429 和 `retry-after-ms: 1`，第三次成功；外面只预约一次 `new QuotaScheduler(1).schedule('a', {rpm:1,rpd:1}, () => provider.chat(...))`，实测 **33ms 内 3 个请求，callsMade=1**，SDK 默认重试绕过了账本；独立 fake-timer 用例还确认 Witan 外层重试也会一次预约发三次。
3. 对 `new QuotaScheduler(1)` 并发 schedule 三个不同 key，三个请求全部执行、callsMade=3：总预算检查在 await 前，计数在 await 后，预约并不原子化。
4. 两个 participant 即使复用同一 key/endpoint，只要 ID 不同，就可分别使用 rpd=1；“按 participant 分开计数”被注释成限制，未满足首轮要求的共享账户边界。

修复建议：关闭 SDK 自带重试，将每次实际请求尝试（包括 Witan 重试）统一放入调度入口；在首个 await 前原子预约单场总预算，并为配额等待/重试传播取消和有界等待。提供显式配额组，使同账户别名共用账本；短期限流尊重服务端冷却时间，日额度耗尽停止或降级。callsMade 应与定义清楚的预算计数一致。

### Slice1 R08：结构化字段缺失/类型错误仍能形成“成功”结果

位置：[src/deliberation/output.ts:153](/home/hatch/workspace/witan/src/deliberation/output.ts:153)、[决策解析处:182](/home/hatch/workspace/witan/src/deliberation/output.ts:182)、[src/deliberation/protocol.ts:301](/home/hatch/workspace/witan/src/deliberation/protocol.ts:301) 和 [总状态处:321](/home/hatch/workspace/witan/src/deliberation/protocol.ts:321)。

复现：沿首轮的“输出与机器状态相矛盾”路径，分别让三个角色输出以下 JSON fenced block，其他轮次正常成功：

```json
{"candidates": []}
```

```json
{"passed": true, "issues": "这里报告了问题"}
```

```json
{"confidence": "high", "dissent": "存在未解决分歧", "approved_actions": []}
```

实测得到 **status=completed、parseErrors=[]、conclusion=""、issues=[]、dissent=[]**；核验被标为 passed，决策被标为 high。旧的子串误判和 2000 字截断确实已修复，但仍未实现完整 schema 校验。带一部分非法行动项的输出也可能在产生 parseErrors 后保留 decide=ok，因为阶段只看 confidence。

修复建议：完整校验所有必填字段及数组元素，要求有效的非空结论；不能把非法 issues/dissent 默认成“无问题/无分歧”。解析状态须参与阶段及整体状态计算，失败时保留完整原文、返回 unknown/partial，并阻止把未验证完整的决策清单作为成功交接。

### Slice1 R10：超时回收仍只覆盖直接子进程

位置：[src/providers/cli/base.ts:110](/home/hatch/workspace/witan/src/providers/cli/base.ts:110)、[超时升级处:122](/home/hatch/workspace/witan/src/providers/cli/base.ts:122)、[提前结算处:126](/home/hatch/workspace/witan/src/providers/cli/base.ts:126)。

复现：CLI 替身启动一个普通孙进程，父进程忽略 SIGTERM；设置 timeoutMs=300 并调用实际 runCli。约 **5.3 秒**后 Promise 拒绝，但孙进程仍存活，随后由 harness 手动 SIGKILL 清理。spawn 没有建立可管理的进程组，child.kill 只针对直接 PID，升级后还先 reject、再依赖后续 close 回收。

已通过的子项是默认 10 分钟期限、直接子进程 SIGTERM→SIGKILL，以及 --version 成功后 clearTimeout；不能据此宣称整个进程树已回收。修复建议：建立平台适配的进程组/树终止与等待退出流程，统一清理升级定时器，只有确认退出或记录明确的回收失败后才完成取消；对默认期限和进程树分别保留回归测试。

### Slice2 R03：shutdown 未取消业务 job，会继续派生工作

位置：[src/mcp/server.ts:80](/home/hatch/workspace/witan/src/mcp/server.ts:80)、[src/cli.ts:152](/home/hatch/workspace/witan/src/cli.ts:152)、[src/providers/cli/base.ts:42](/home/hatch/workspace/witan/src/providers/cli/base.ts:42)、[未注册预检进程处:180](/home/hatch/workspace/witan/src/providers/cli/base.ts:180)、[src/mcp/jobs.ts:213](/home/hatch/workspace/witan/src/mcp/jobs.ts:213)。

实际进程复现：

1. 配置 c=受控 codex-cli、m=mock，deliberators=[c,m]，summarizer/decider=c、verifier=m，effort=quick；替身 --version 成功，生成进程忽略 SIGTERM。
2. 确认生成启动后关闭 MCP stdin；另两组分别发送 SIGINT、SIGTERM。
3. shutdown 在约 3 秒杀掉当前生成进程，但 m 已有成功观点，job 继续进入 summarize，在关闭后约 **3.07 秒又启动一个 CLI**；约 **8.05 秒**服务以 0 退出，新 CLI 仍存活。
4. 另让替身挂在 --version，收到 EOF 后约 8.06 秒服务退出，该预检进程也仍存活：它没有加入 liveChildren，其 10 秒超时器随父进程消失。

三种关闭触发均实测复现，残留替身随后全部由 harness 显式终止。这仍是首轮 R03 的资源失管，新增一次 kill 和一次升级并没有关闭问题。

修复建议：JobManager 提供关闭/取消接口并拒绝新 job，把 AbortSignal 贯穿预检、chat、重试和配额等待；关闭后禁止进入后续阶段或再 spawn。server 应等待异步 shutdown，在有限期限内终止并等待全部受管进程树，预检进程也必须注册；不能只调用一次全局 kill 后等待 process.exit。

## 未关闭的首轮问题：P2

### Slice1 R15：内核入口和 CLI 参数仍绕过有效校验

位置：[src/deliberation/protocol.ts:82](/home/hatch/workspace/witan/src/deliberation/protocol.ts:82)、[src/config/loader.ts:44](/home/hatch/workspace/witan/src/config/loader.ts:44)、[src/cli.ts:46](/home/hatch/workspace/witan/src/cli.ts:46)。

复现：

- 单独调用 validateConfig，0、-1、NaN、Infinity 及重复 deliberator 均被拒绝；但将相同配置直接传给公开 deliberate，max_rounds=0 仍跳过讨论而完成后处理，`deliberators: ['a','a']` 仍产生同一参与者的两次响应。
- 把合法配置改为 version=999、transport='unknown'，validateConfig 仍通过；显式空 YAML 也被 loadConfig 合成为默认配置并通过验证，未验证原始文档结构。
- 使用全 mock、max_rounds=1 的配置执行 `node dist/cli.js deliberate q -c CONFIG --rounds VALUE -o RESULT`，VALUE 为 `2junk` / `1.9` / `2e2` 时均退出 0，结果分别为 **2 / 1 / 2 轮**；不是用户传入值的严格整数解释。

修复建议：在内核公开入口、任何 provider 构造/预检之前调用完整运行时校验，验证配置版本、结构、支持的 transport、角色及数值；明确显式空文档策略。CLI 使用完整字符串的整数校验和 Number 转换，再执行 1..10 边界检查，不能用 parseInt 的前缀成功替代校验。

### Slice1 R18：没有模型枚举权限仍被误判为不能聊天

位置：[src/providers/api/openai-compatible.ts:66](/home/hatch/workspace/witan/src/providers/api/openai-compatible.ts:66)。

复现：真实 SDK 使用同一 fetch 替身，`/models` 返回 404 时 availability.available=true，chat 成功，原 404 路径已关闭；只把 `/models` 改成 **403 model enumeration forbidden**，chat 仍返回 `chat works`，availability 却变为 false，协议会排除它。首轮已明确包含“key 没有枚举权限”的场景，不能只验 404。

修复建议：发现接口的 403 不足以否定目标 chat 能力，应记录“枚举不可用、聊天未验证”并让正常 chat 路径尝试/降级；区分凭证确定失效与发现接口权限不足，使用 SDK 的状态字段而非正文数字子串判定错误。

### Slice1 R20：缺失/非法行动字段仍被包装为正常清单

位置：[src/deliberation/output.ts:101](/home/hatch/workspace/witan/src/deliberation/output.ts:101)、[字段默认处:127](/home/hatch/workspace/witan/src/deliberation/output.ts:127)、[src/deliberation/protocol.ts:228](/home/hatch/workspace/witan/src/deliberation/protocol.ts:228)。

复现：首轮数组 `[null,42,"text",{}, {"owner":"arbitrary-route","title":{}}]` 现在得到空清单和五条错误，合法 `[]` 仍无错误，这部分通过；但 `parseActionItems(undefined/null, errors, ...)` 仍返回空数组且 errors 为空，总结 `{}`、决策 `approved_actions:null` 均与明确的空清单无法区分。另输入 `[{title:'T', owner:'executor', detail:42, verification:{}}]`，实测得到可交接的 action-1，detail/verification 都被改为空串且没有解析错误；超过 50 项还会静默截尾。

修复建议：只有显式合法数组（包括 `[]`）才算清单解析成功，缺字段和 null 应报字段级错误；校验每项必填字符串及 owner，拒绝缺失/错误类型的 detail 和 verification，超限应明确报错。把解析成功状态传回各阶段并影响总状态；不要生成缺失验证条件的默认执行项。R08 负责整体 schema/状态，这里单独负责行动契约，二者不是新增问题重复计数。

### Slice2 R04：非法 ID 仍通过报文校验

位置：[src/mcp/server.ts:54](/home/hatch/workspace/witan/src/mcp/server.ts:54) 和 [通知判别处:95](/home/hatch/workspace/witan/src/mcp/server.ts:95)。

复现：保持真实 MCP stdin 打开，依次发送 null/标量/数组、坏 JSON、错误 jsonrpc、对象 ID、错误 params，均返回 -32600/-32700，随后 id=0 的 ping 正常，原服务崩溃已修复；但 `{"jsonrpc":"2.0","id":null,"method":"ping"}` 被静默忽略，而 id=1.5 的同类请求得到正常 result。asRequest 也直接接受这两种 ID。

MCP 此版本要求请求 ID 为字符串或整数且不可为 null，通知则必须不含 ID：[2024-11-05 消息规范](https://modelcontextprotocol.io/specification/2024-11-05/basic/messages#requests)。修复建议：按 ID 属性是否存在区分通知；显式 null、非整数或非有限数值返回 Invalid Request，不进入通知路径，并补实际传输测试；无需撤销已修好的无 ID 通知处理。

### Slice2 R06：status 工具仍未验证字符串契约

位置：[src/cli.ts:145](/home/hatch/workspace/witan/src/cli.ts:145)、[src/mcp/server.ts:144](/home/hatch/workspace/witan/src/mcp/server.ts:144)。

复现：实际 tools/call 创建一个 job 并取得 ID，随后向 deliberation_status 发送 `{"job_id":["该真实ID"]}`；服务成功返回该 job，未报告字段类型错误，因为 String([id]) 等于 id。原报告指出的强制 String 化仍原样存在；deliberate 的其他非法字段已实际确认同步拒绝。

修复建议：两个工具分别验证 arguments 根对象与字段；status 要求非空字符串 job_id，移除 String 转换，对 null/数组/数字/对象给出一致的参数错误，且不调用 manager.get。工具公开 schema 与运行时范围约束应保持一致。

## 新发现的问题

### N01 · P1：有 corrected_summary 时，核验问题没有传给决策者

位置：[src/deliberation/protocol.ts:263](/home/hatch/workspace/witan/src/deliberation/protocol.ts:263) 和 [决策请求处:287](/home/hatch/workspace/witan/src/deliberation/protocol.ts:287)。

复现：核验者返回 `{"passed":false,"issues":["BLOCKING-ISSUE-ONLY-IN-ISSUES"],"corrected_summary":"CORRECTED-SUMMARY"}`，捕获 decider 的完整 messages。实测结果对象中保留了该 issue，但决策请求只有 `核验状态：failed` 和 `CORRECTED-SUMMARY`，完全没有 issue 的唯一标记，也没有原始核验报告。

原因是 verifiedConclusion 优先替换成 correctedSummary，随后决策阶段只发送这个字段，没有发送 verification.issues/rawText；修正总结和逐项风险并不保证包含相同信息，决策者因此无法完整处理核验否决依据。这是修复后可信输出链路中的新缺口，区别于 R07 已修复的“最终行动取错来源”。

修复建议：决策请求始终携带结构化的 verification.status、issues、corrected_summary，并保留必要的原文依据；不能以修正总结替换问题清单。增加上述唯一标记断言，并验证最终决策能明确处理已报告的问题。

### N02 · P2：每个 CLI provider 创建的临时目录没有回收

位置：[src/providers/cli/base.ts:81](/home/hatch/workspace/witan/src/providers/cli/base.ts:81)、[src/providers/types.ts:23](/home/hatch/workspace/witan/src/providers/types.ts:23)、[src/mcp/jobs.ts:185](/home/hatch/workspace/witan/src/mcp/jobs.ts:185)。

复现：创建 CLI provider，执行正常 --version 预检及失败/超时生成；调用结束、进程关闭后检查其 cwd，目录仍存在，需 harness 自行 rm。MCP 每个 job 会重新解析并创建 provider，完成 job 淘汰也不会删除这些目录；源码没有 dispose 或任何临时目录清理路径，长期运行会持续积累目录/可能的 CLI 产物，100 项结果缓存上限不能约束磁盘残留。

修复建议：记录目录所有权，为 provider 增加可等待的资源释放接口，在成功、blocked、异常及 shutdown 的 finally 中于子进程退出后清理；只删除 Witan 自己创建的目录，不能删除显式传入的 cwd。用多个完成/失败 job 检查临时目录数恢复基线。该问题来自首轮 R01 引入独立目录后的资源管理遗漏。

