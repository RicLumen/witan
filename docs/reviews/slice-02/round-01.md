**Witan MCP Server 代码审查**

审查日期：2026-10-18。基线：`6d0e0d1`（Slice 2）。

结论：`initialize → tools/list → deliberate → deliberation_status` 的正常路径已打通，异步返回 job_id 的设计也能避免让单次 MCP 调用等待整场研讨。但当前任务生命周期和跨任务配额存在确定缺陷，尚不适合作为长期运行的宿主能力验收。本报告共列出 **7 项问题：3 项 P1、4 项 P2**。P1 涉及结果丢失、资源失管或配额失效，应优先修复；P2 涉及输入、协议异常及容量边界下的确定错误。

审查以 `src/mcp/server.ts`、`src/mcp/jobs.ts` 和 `src/cli.ts` 新增的 `mcp` 命令为主；阅读了上一轮 `REVIEW.md`，并追踪配置、调度器和 provider 的调用关系。本轮仅报告 Slice 2 的问题，不重新展开上一轮内核审查。

**R01 · P1：清理逻辑会删除仍在运行的超时 job，最终结果永久不可查询**

位置：[src/mcp/jobs.ts:64](/home/hatch/workspace/witan/src/mcp/jobs.ts:64)，以及[超时状态赋值处](/home/hatch/workspace/witan/src/mcp/jobs.ts:73)、[完成后更新处](/home/hatch/workspace/witan/src/mcp/jobs.ts:105)。

清理条件是 `j.status !== 'running'`，但 `timeout` 明确表示后台仍在执行。Map 超过 100 项时，这类 job 会被当成已结束任务删除。后续 `run()` 只更新闭包中的 `job` 对象，不会把它重新放回 Map。

复现：用受控 mock 暂停生成；让第一个 job 的 5ms 预算到期，再启动 99 个未完成 job，此时第一个 job 尚可查询；启动第 101 个 job 后，它立即消失。放行 mock 后，第一个对象确实变成 `completed`，但 `manager.get(first.id)` 仍是 `undefined`。宿主轮询会得到 `Unknown job_id`，已经花费资源取得的结果丢失，违背“超时后继续轮询可取得真实结果”的公开契约。

建议：用 `finishedAt` 或独立的执行生命周期判断是否真正结束，只清理明确的终态；`running` 和当前语义下的 `timeout` 都属于活动任务。验收必须覆盖“超时 → 容量清理 → 后台完成”，同一个 job_id 在完成前后均应可查，并保留约定的完成结果读取窗口。

**R02 · P1：每个 job 重建调度器，同一参与者的 RPM/RPD 在任务之间完全失效**

位置：[src/mcp/jobs.ts:102](/home/hatch/workspace/witan/src/mcp/jobs.ts:102)；关联状态位于 [src/deliberation/scheduler.ts:27](/home/hatch/workspace/witan/src/deliberation/scheduler.ts:27)。

每次 `deliberate` 都收到新的 `QuotaScheduler`。RPM 时间戳与每日调用计数都是该实例的内存状态，因此多个 job 即使用同一配置、同一 participant、同一凭证，也会各自认为配额尚未使用。顺序提交新 job 同样重置 RPD。

复现：参与者 `a` 配置 `rpm: 1, rpd: 1`，只担任每个 quick job 的首轮 deliberator；其他角色由不限额的 mock 承担。启动两个并发 job，再启动第三个顺序 job，三个 job 全部 `completed`；`a` 实际被调用 3 次，前两次调用间隔为 0ms。这既突破 RPM，也突破 RPD。真实服务可能随后返回 429，或继续消耗本应被预算拒绝的请求。

建议：在长驻服务中维护跨 job 的参与者配额账本及串行预约机制，同时保留独立的单 job 总调用预算和 `calls_made`。直接共用现有整个 scheduler 也不够：其中的 200 次上限和总计数会变成全服务累计值，而且并发等待需要原子预约。验收应同时检查并发 RPM、顺序 RPD、单 job 调用上限和各 job 的独立计数。这是 MCP 多任务入口的集成缺口。

**R03 · P1：宿主关闭 stdio 时直接退出，活动 CLI 子进程没有回收保证**

位置：[src/mcp/server.ts:128](/home/hatch/workspace/witan/src/mcp/server.ts:128)、[src/cli.ts:118](/home/hatch/workspace/witan/src/cli.ts:118)、[src/mcp/jobs.ts:80](/home/hatch/workspace/witan/src/mcp/jobs.ts:80)；子进程创建位于 [src/providers/cli/base.ts:81](/home/hatch/workspace/witan/src/providers/cli/base.ts:81)。

EOF 处理直接调用 `process.exit(0)`；server 没有关闭回调，JobManager 也没有取消、等待或回收活动执行的接口。`SIGINT`/`SIGTERM` 同样没有这条回收链路。父进程退出不会自动终止普通子进程，provider 的超时计时器也随父进程消失。

复现：通过 `CODEX_BIN` 指向一个受控 CLI 替身；它能通过 `--version`，收到生成请求后保持运行。启动 job 并确认替身进程已开始，再关闭 MCP 输入流。MCP 服务以 0 退出，替身进程仍存活并被测试进程接管。测试随后显式终止并回收了该进程，没有调用真实 Codex 或模型。

影响是宿主退出后，后台生成可能继续运行，结果却已随内存 job 表消失。替身证明的是服务器没有回收保证；本次未验证真实 Codex 是否另有父进程监测机制。

建议：把 EOF 和进程终止信号接入统一的 shutdown：停止接收新任务，取消活动 job、重试和配额等待，向 provider 传播取消，终止并等待 CLI 子进程退出，再在有限期限内结束服务。验收使用不主动响应终止的子进程，检查升级终止及最终回收。这属于服务关闭时的资源管理，与软预算超时后继续运行的策略独立。[MCP 生命周期规范](https://modelcontextprotocol.io/specification/2024-11-05/basic/lifecycle#shutdown)将关闭子进程输入流列为 stdio 宿主的正常退出步骤。

**R04 · P2：JSON 解析后没有消息结构校验，单行 `null` 可使整个服务崩溃**

位置：[src/mcp/server.ts:61](/home/hatch/workspace/witan/src/mcp/server.ts:61)，以及[错误兜底中的解引用](/home/hatch/workspace/witan/src/mcp/server.ts:69)。

`JSON.parse()` 的返回值被直接当成 `JsonRpcRequest`，TypeScript 类型不会提供运行时保护。`null` 在 `handleRequest()` 读取 `req.id` 时触发拒绝，外层 `.catch()` 又读取同一个 `req.id`，产生新的未处理拒绝。

复现：正常 initialize 后，保持 stdin 打开并发送 `null\n`，在 Node v24.20.0 下服务以退出码 1 结束，错误为 `Cannot read properties of null (reading 'id')`。其他活动 job 也随进程终止。另已确认 `jsonrpc: "1.0"` 的 ping 被正常执行；非法 JSON 则被静默丢弃，没有错误响应或日志。

建议：解析后先区分对象、请求及通知，校验 `jsonrpc`、`method`、非 null 且类型正确的 ID、对象形式的 MCP params，再进入分发。为解析失败和非法请求建立明确的 `-32700` / `-32600` 处理，错误兜底不得再次访问未验证对象。验收覆盖 `null`、标量、缺 method、错误版本和非法 ID，并确认后续合法 ping 仍可处理。相关规则见 [JSON-RPC 2.0 错误定义](https://www.jsonrpc.org/specification#response_object)及 [MCP 消息格式](https://modelcontextprotocol.io/specification/2024-11-05/basic/messages)。

**R05 · P2：MAX_JOBS 无法限制突发任务，完成后也不会恢复到缓存上限**

位置：[src/mcp/jobs.ts:61](/home/hatch/workspace/witan/src/mcp/jobs.ts:61)，以及[唯一的清理入口](/home/hatch/workspace/witan/src/mcp/jobs.ts:63)。

所有任务都先入表并立即运行。超过 100 项时，如果当时全是 `running`，一个也不会清理；任务完成时没有补充清理。之后每次 start 只删除一个旧任务，新增一项恰好抵消删除，因此已经超出的数量不会回落。

复现：让 150 个 quick job 同时等待受控 mock，Map 大小达到 150；放行并等待全部完成后仍为 150；再启动并完成一个 job，仍为 150。任务还保留整份 `DeliberationResult`，包括各轮模型原文。持续运行的 MCP 服务因此可能同时积累大量执行与结果内存。

建议：分别设置活动任务的接纳上限和完成结果的容量/TTL；达到活动上限时排队或明确拒绝。完成结果应在任务结束和新任务接纳时清理到目标容量，并遵守 R01 的活动任务保护。验收检查突发请求的执行并发数、排队/拒绝行为，以及全部结束后缓存确实回落，而非删除仍在执行的任务来满足上限。

**R06 · P2：工具 schema 没有执行校验，非法 effort 可跳过全部辩论，时长边界也会失真**

位置：[src/cli.ts:128](/home/hatch/workspace/witan/src/cli.ts:128)、[src/mcp/jobs.ts:53](/home/hatch/workspace/witan/src/mcp/jobs.ts:53)、[预算计时器](/home/hatch/workspace/witan/src/mcp/jobs.ts:68)、[参数拼接](/home/hatch/workspace/witan/src/mcp/jobs.ts:123)。

入口只做类型断言；`start()` 仅检查 question 和 effort 的对象属性真值，没有按公开的 inputSchema 校验全部字段。`EFFORT_ROUNDS` 继承 Object 原型，`toString`、`constructor`、`__proto__` 等名称会绕过白名单；配置验证又发生在覆盖 `max_rounds` 之前。

已复现的结果如下，均通过实际源码执行：

| 输入 | 当前行为 | 应有行为 |
| --- | --- | --- |
| `effort: "toString"` | 被接纳，零轮辩论，仍调用总结/核验/决策；给这些阶段合法 JSON 后得到 `completed`、`confidence: high`、`calls_made: 3`。 | 拒绝非枚举值，不创建 job 或调用模型。 |
| `context: 42` / `constraints: "abc"` | 先返回 job_id，随后以 `.trim` / `.map is not a function` 失败。 | 同步给出字段级参数错误。 |
| `candidates: [{}]` / `constraints: [{}]` | 继续发起模型调用，话题中分别出现 `- undefined` / `- [object Object]`。 | 校验元素及必填 label，拒绝改变问题含义的非法输入。 |
| `max_duration_ms: 2147483648` | schema 允许该正数，但 Node 将定时器截成 1ms；暂停生成时，30ms 内已变为 `timeout`。 | 明确拒绝超上限时长，或正确分段计时。 |

`max_duration_ms` 也未检查实际类型、有限性及下界；0 和负数会静默改用 15 分钟。`deliberation_status` 把任意 `job_id` 强制 `String()` 化，亦未执行声明的字符串契约。宿主展示 schema 不等于服务端已经验证输入；[MCP 工具规范](https://modelcontextprotocol.io/specification/2024-11-05/server/tools#security-considerations)要求服务端校验工具输入。定时器超过 `2147483647` 后按 1ms 处理是 [Node 官方文档规定的行为](https://nodejs.org/api/timers.html#settimeoutcallback-delay-args)。

建议：在创建 job、加载 provider 之前统一执行运行时校验，覆盖根 arguments 对象及六个参数；effort 使用严格枚举或自有属性判断。时长应明确默认值与允许范围，在 schema 和实现中一致约束，通常要求有限正整数；使用原生单次定时器时还应限制其上界。覆盖后的配置应再次满足内核前置条件。合法输入的轮数和 topic 拼接本次已验证，问题在于非法输入未被挡住。

**R07 · P2：已计算 isNotification，但已知方法仍会向通知发送响应**

位置：[src/mcp/server.ts:77](/home/hatch/workspace/witan/src/mcp/server.ts:77)、[ping 分支](/home/hatch/workspace/witan/src/mcp/server.ts:90)、[tools/call 分支](/home/hatch/workspace/witan/src/mcp/server.ts:98)。

`isNotification` 只在 default 分支生效。其他已知方法即使没有 ID，仍会调用 reply，并由 `id ?? null` 生成 `id: null` 的响应；无 ID 的 `tools/call` 还会实际启动业务。

复现：完成初始化后发送 `{"jsonrpc":"2.0","method":"ping"}`，服务输出 `{"jsonrpc":"2.0","id":null,"result":{}}`。这不是合法的请求配对响应，严格宿主可能将其报为异常消息。正常的 `notifications/initialized` 和未知通知没有这个问题。

建议：分发前统一区分请求与通知；仅执行支持的通知方法，对通知不得发送响应，也不要把仅支持请求形式的工具调用作为通知启动任务。`id: null` 在 MCP 中应视为非法请求，而非通知。验收覆盖已知方法无 ID、未知通知和正常 `id: 0` 请求，检查通知不会产生任何响应。见 [JSON-RPC 通知规则](https://www.jsonrpc.org/specification#notification)与 [MCP 通知格式](https://modelcontextprotocol.io/specification/2024-11-05/basic/messages#notifications)。

**对五项审查重点的结论**

| 重点 | 结论 |
| --- | --- |
| MCP framing | 换行分隔 JSON 正确，stdio 无需 Content-Length；UTF-8 解码使用 setEncoding，输出中的文本换行经过 JSON.stringify 转义；日志走 stderr。异常消息处理见 R04、R07。[stdio 规范](https://modelcontextprotocol.io/specification/2024-11-05/basic/transports#stdio)支持这种 framing。 |
| initialize / tools/list / tools/call | 声明 `tools: {}`、返回两项工具列表，以及通过 text content 返回 JSON，均适用于其声明的 `2024-11-05` 版本。未知工具使用 `-32602`，业务错误使用 `isError: true`，正常路径成立。固定返回旧版本本身不是协商错误：服务端只支持该版本时可以回报它，宿主不支持则断开，见[版本协商规则](https://modelcontextprotocol.io/specification/2024-11-05/basic/lifecycle#version-negotiation)。本次未验证真实 Codex 的具体版本是否接受它。 |
| 异步 job 与预算 | start 先注册 job，再启动异步执行，正常调用能立即拿到 ID；结果更新与定时器回调没有观察到覆盖终态的竞态。实际缺陷是活动超时任务被清理、跨任务限额缺失和关闭时失管。 |
| max_duration_ms 的语义 | 当前实现是**软期限**：只将状态改为 timeout，后续模型调用仍会继续；未发生淘汰时，之后能用同一 ID 取得真实结果。这与工具描述一致，也确实独立于 MCP 传输超时，但它不限制总执行时长或总花费。若产品要求硬执行预算，需要另行传播 deadline/取消；不能把当前实现视为硬上限作验收。数值边界见 R06。 |
| 参数契约 | 合法 question/context/constraints/candidates 会完整进入 topic；quick/standard/deep 分别执行 1/2/3 轮，未传 effort 默认 2 轮，会覆盖配置轮数，与工具描述一致。约束文本没有额外的程序化满足性检查，本轮也没有据此认定自然语言决策已保证满足所有约束。非法参数见 R06。 |
| 错误路径 | 缺失、空白及非字符串 question 被即时拒绝；未知 job_id 返回 isError。启动时 YAML 损坏会在启动协议前退出、错误走 stderr；服务启动后配置损坏，会留下 failed job，修复文件后可再次提交。配置读取抛 Error 及 deliberate 因未知 transport 抛 Error 也均转换为带 error 的 failed job。宿主应按 status 处理这些轮询结果，不能假设每种状态都有 conclusion 等结果字段。 |

MCP 的 `notifications/cancelled` 针对尚未完成的 RPC request，而 deliberate 返回后，RPC 已完成、业务 job 仍在运行，因此它不会自然成为“取消 job”接口。本轮没有把缺少第三个取消工具列为缺陷；R03 的关闭回收仍须落实。相关区分见 [MCP 取消规则](https://modelcontextprotocol.io/specification/2024-11-05/basic/utilities/cancellation#behavior-requirements)。

**验证记录与限制**

- `npx tsc --noEmit`：通过。
- `npm test`：22/22 通过，现有 Vitest 用例未覆盖 MCP 层。
- 现有 `test-mcp-client.mjs`：使用独立临时配置执行，通过 initialize、工具列表、错误路径及 job 轮询；最终 mock 结果为 partial，脚本未验证真实模型结论。
- 针对源码另运行了临时 harness，复现 R01、R02、R04、R05、R06、R07，并检查合法参数、各 effort 轮数、配置损坏与恢复。R01/R02/R05 的 provider 仅作进程内 mock 替换，未改源码。
- R03 使用实际 MCP 子进程与受控 CLI 替身，观察 EOF 后的子进程存活，并显式回收。未调用真实模型、真实 Codex 或外部推理 endpoint。
- 审查过程中未修改源码、依赖声明或已有测试；测试产生的跟踪缓存已恢复。仓库交付物仅为本报告。脚本客户端通过不能替代目标版本 Codex 或官方 SDK 的端到端兼容性测试。

建议先修 R01–R03，建立任务生命周期、跨任务配额和关闭回收，再补齐输入及协议边界。修复验收至少应包含“超时任务跨容量清理仍可取回结果”“两个 job 共享同一 RPM/RPD”“EOF 后无受管 CLI 残留”“突发任务结束后缓存回落”“非法 effort 不调用模型”和“异常报文不导致进程退出”。
