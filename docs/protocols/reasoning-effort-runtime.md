---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-24
applies_to: release/v0.6
---

# reasoning_effort 运行时请求编码（ROADMAP 第 7 项）

## 目标

把已落地的 `reasoning_effort` 预设（配置字段、能力目录、加载校验）真正送进
各 provider 的生成请求：参与者在配置里选的原生档位，从此决定它每一次生成
调用的思考强度；请求值与生效值在运行记录里可查。

已定决策（本 spec 不重开）：不做归一化档位、存原生值透传；承诺仅限能力目录
已核实的 transport/model 组合，目录外标 `unknown`（≠ 不支持）；按 participant
预设，v1/v2 都生效；属 provider 层配置，不改变协议阶段与输出结构；无效档位
不发送（回落 provider 默认）并报告请求值与实际生效值；与协议参数 `effort`
（轮数）命名与语义独立。

## 现状（不在本 spec 重做）

- 配置字段 `participants[].reasoning_effort`、交互选档、源码范围写入：已落地
  （`docs/guides/witan-models.md`）。
- 解析状态机 `resolveReasoningEffort(transport, model, requested)`：
  `unset` / `ok{effective=requested}` / `unverified{目录外，effective=requested，
  warning}` / `invalid{已核实不支持或非原生选项，warning}`。
- 加载校验：invalid 从生效配置剔除（不回写文件）、unverified 保留，均告警。
- 目录现状：codex-cli GPT 系与 openai-compatible:gpt-6.1-sol 为
  low/medium/high/xhigh/max/ultra；gemini-api flash/pro 为 low/medium/high；
  claude-code:claude-sonnet-5 与 mock:mock 为已核实空集。

缺口：`factory.createProvider` 不传档位，任何 transport 的请求里都没有这个
参数；`witan models` 保存时如实标注「运行时编码未实现、暂不生效」。

## 范围

1. 生效档位经 factory 构造绑定到 provider 实例，各 transport 在 `chat()`
   请求构造时编码。
2. 加载解析的诊断记录（请求值/生效值/状态）保留到运行层，运行开始时快照，
   供报告使用。
3. 三个有编码通道的 transport 的原生编码：codex-cli、openai-compatible、
   gemini-api。
4. 无编码通道的 transport（claude-code、mock）在配了档位时的明确语义。
5. 报告面：MCP 作业元数据 + CLI 汇总；协议结果结构不变。
6. 相关文案如实化：`witan models` 保存提示、模型指南中「暂不生效」的标注。

## 非目标

- 不改目录条目与解析状态机语义；不新增 transport；不迁移任何 SDK
  （类型缺口在适配器边界用局部类型兼容解决）。
- 不做档位实测调优、不改任何默认值（ROADMAP 第 8 项，另行决策）。
- 不做 level↔budget 之类的跨形态映射；不承诺目录外端点的行为。
- v2 延后项（逐 attempt 精确计量等）不在本 spec 顺带解决。

## 设计

### 1. 绑定点：构造时绑定，不走调用参数

- `createProvider(id, cfg)` 在构造前用既有 resolver 对该 participant 做
  **运行时解析**（见 §2 的顺序要求），把 `effectiveReasoningEffort?: string`
  作为不可变实例配置交给 provider；`chat()` 内部编码。
- `ProviderCallOptions` 保持只承载调用级控制（`signal` 等），不加档位字段——
  参与者在一次运行内固定，逐调用透传只会增加漏传与阶段间不一致的风险。
- provider 实例即运行快照：换模型必须重新解析、重新构造，不存在运行时
  改字段（含「探针临时清空」式做法，并发下会串值，明确禁止）。
- 可用性探针永不带档位：CLI 探针走 `--version`、不经生成参数构造；HTTP
  探针（模型列表等）不加档位字段。探针行为与本项之前逐字一致。

### 2. 解析顺序与诊断记录

- loader 现会删除 invalid 的 `reasoning_effort`，运行层只看生效配置将无法
  区分「没填」与「填错被剔除」。加载解析时同步产出**旁路诊断记录**，
  按 participant 保存 `{ participant, transport, model, requested,
  effective, state }`：
  - 不回写 YAML、不进入协议输入、不改变生效配置的既有语义。
  - 运行开始时取快照（不在结束时重读配置文件）。
- 运行时解析必须复用同一 resolver，且覆盖所有入口（YAML 加载、程序化
  构造配置、直接调用 factory）——不能只依赖「先过 loader」这一条路径。
- **默认模型顺序**：factory 会为部分 transport 补默认模型（如 Gemini）。
  运行时解析须先确定真正要构造的模型，再解析；加载诊断保留。真实模型仍由
  外部默认决定时（如 Codex 未指定模型），按 unknown 处理，不假装已核实。
- **归并规则（加载诊断与运行时解析合成为一条运行记录）**：每 participant
  的运行快照只有一条记录，在**运行准备完成时**（默认模型已确定、运行时
  解析已执行）冻结，字段来源固定如下，不允许两份记录各表一面：
  - `requested`：用户**原始配置**里的值（loader 剔除前），未配置为 `null`。
    加载诊断记录是原始值的载体——生效配置被剔除不得连带丢失它。
  - `transport` / `model`：最终构造值（默认模型补全之后）。
  - `state` / `effective`：以（最终 transport、最终 model、原始 requested）
    在运行准备时调 resolver 的结果——**运行时解析对「实际编码什么」具有
    权威性**；加载解析只是咨询性的（其告警照旧在加载时给出），当模型是
    补全的默认值时两者可以不同，快照以运行时结果为准。
  - 两个规范例子：①gemini-api 不填 model、配 `ultra`——加载为
    unverified/ultra，运行补全 flash 后为 invalid，快照记
    `requested=ultra, effective=null, state=invalid`，请求中无档位；
    ②显式模型 + 无效值——加载已从生效配置剔除，运行快照仍记
    `requested=<原值>, state=invalid`，**不得**退化成 `unset`。
- 字段语义：`effective` 只表示「witan 解析后用于构造请求的值」，不声称
  服务端实际采用；`null` 表示省略参数，不推测 provider 默认值。诊断记录
  不声称「已发送」——未通过准入、未发起生成的 participant 不标已发送；
  本 spec 不把配置状态机扩成请求状态机。

### 3. 逐 transport 编码

| transport | 编码 | 备注 |
|---|---|---|
| codex-cli | 生成参数加 `-c` `model_reasoning_effort="<v>"` | 经 argv 数组传递、配置字符串正确转义，不拼 shell |
| openai-compatible | Chat Completions body 顶层 `reasoning_effort: "<v>"` | 不用 Responses 的嵌套形态 |
| gemini-api | `generationConfig.thinkingConfig.thinkingLevel: "<v>"` | 只发 level，不同时发 thinkingBudget |
| claude-code | 无编码通道 | 见 §4 |
| mock | 无编码通道 | 见 §4；生产目录 `mock:mock` 空集不变 |

- 原生值逐字透传，包括 SDK 本地类型未列的值（如 OpenAI SDK 的
  `ReasoningEffort` 联合类型缺 `max`/`ultra`）：在适配器边界用局部类型
  兼容承接原字符串，**禁止**为迁就 SDK 类型把值降级或改写。
- Gemini 侧同理：`@google/generative-ai` 的 `GenerationConfig` 类型暂无
  `thinkingConfig`，用局部扩展的请求类型承接；不加 `includeThoughts`
  （它控制思考摘要输出，不是强度开关）；`low` 不解释为关闭思考。
- 目录档位是 level 语义时只编码 level；目录外旧模型只认 budget 的，
  level 请求可能失败——保持 unverified 语义，不擅自映射（见 §4）。

### 4. unverified 与无编码通道

- **有编码通道的三个 transport**：unverified 的原值照发，诊断状态标
  `unverified`。这与「保留 + 告警」的加载语义一致：witan 透传用户配置，
  但不声称已核实。
- **失败策略**：严格端点拒绝字段/档位时，保留原始错误、状态码与
  participant 上下文；错误明确指向该参数时如实说明，普通 400 只提示
  「可能相关」，不断言原因。**不自动删参数重试**（那会悄悄改变执行
  条件、让报告失真）；网络/限流重试按现有调度，且保留同一档位。
  请求成功也不证明服务端采用了该值（兼容网关可能忽略字段）——报告
  措辞不得越过这一点。
- **无编码通道的 transport**（claude-code、mock）：已核实条目的档位在
  加载时即判 invalid，不会到达运行时。目录外模型配了档位时 resolver
  给 unverified，但 transport 没有通道可发——生成前明确报告
  「当前 transport 无 reasoning_effort 编码通道」，沿用现有 participant
  失败处理；**禁止**偷偷省略后仍报告 effective=requested，也不得改称
  「模型不支持」（那是目录判断，不是通道事实）。

### 5. 报告面（不改协议输出结构）

- **MCP 作业**：`Job` 增可选字段 `runtime_metadata`，承载 §2 的诊断快照。
  快照在运行创建时冻结于内存（活动作业查询时可读），
  并随作业到达终态时按现有持久化契约一同落盘。`timeout` 是
  `max_duration_ms` 中止后的终态，诊断随该终态落盘。**不得**为此把活动作业
  写入作业文件：现有契约只存终态、读取器视非终态记录为损坏（见
  `docs/architecture/persistence.md`）。进程崩溃后
  非终态作业按既有语义不恢复，其诊断随之消失，不伪造补记；volatile
  模式（`WITAN_STATE_VOLATILE=1`）下诊断只在内存、不落盘。
  `jobToResult()` 在公共外层显式暴露该字段；`DeliberationResult`、
  `ConsensusResultV2`、`v2_result` 等协议字段逐字不变。旧作业无此字段
  表示「历史未记录」，不得伪造为 `unset`。
- **CLI**：deliberate 运行开始打印简短汇总，一行一个 participant，如
  `alice: xhigh → xhigh [ok]`、`bob: ultra → omitted [invalid]`；人类可读
  报告增配置小节。CLI 原始 JSON 输出（`--output`）结构不变，不为元数据
  换外壳；需要机器可读元数据时以作业记录为准。
- MCP 外层新增字段属公共接口变更：加兼容性断言（旧客户端忽略未知字段
  的既有行为不变、协议字段集合逐字不变）。

### 6. 文案如实化

- `src/models/command.ts` 保存提示改为：「reasoning_effort 已保存为参与者
  预设；生成请求将按运行时解析结果编码。无效值省略；目录外值会告警，
  有编码通道时尝试发送、无编码通道时在生成前明确报错；运行报告显示
  请求值与有效配置。」并注明与协议轮数 `effort` 独立。
- `docs/guides/witan-models.md` 中「运行时编码落地前不生效」的标注随
  实现切片同步更新。
- 一切文案不得承诺「目录核实 = 任意兼容端点已核实」：自定义 `base_url`
  的端点可能拒绝标准字段，目录契约只覆盖已核实的组合。

## 验收标准

1. 四个解析状态在「配置 → 运行」全程可区分：invalid 不发送、但报告仍
   保留其原请求值；unset 的 participant 请求中无档位痕迹。§2 的两个
   规范例子（默认模型补全后 unverified→invalid、显式模型 invalid 不
   退化为 unset）各有「诊断字段 + 最终请求」联合断言。
2. codex-cli：捕获真实 spawn argv，断言 `-c` 后为一整个正确转义的
   `model_reasoning_effort="<v>"` 参数；unset/invalid 时该参数不出现。
3. openai-compatible：捕获最终 HTTP body，字段名与值准确（含 `max`、
   `ultra` 原值不被改写）；省略时字段真正不存在于 body。
4. gemini-api：捕获最终 HTTP body，`thinkingLevel` 嵌套位置正确；无
   `thinkingBudget`、无 `includeThoughts` 新增。
5. 探针：所有 transport 的 availability 请求不带档位、不触发生成。
6. unverified：有通道 transport 原值照发；严格端点返回 400 后不删参数
   重试、不误报回落默认，原始错误保留。
7. 无通道 transport + 目录外模型 + 配了档位：生成前明确报「无编码
   通道」，不发送、不改称不支持。
8. 隔离：同一模型两个 participant 不同档位互不串值；调度重试保持
   原档位。
9. v1、v2 各至少一条「配置 → 生成调用」集成路径（用获准入的 API
   transport + 录制型 provider 或本地捕获服务）；codex 以 transport
   层测试验收，不放宽 v1 的 zero-tool 准入。
10. mock 纪律：生产 `mock:mock` 空集不变；`mock + effort` 验证
    invalid/省略路径；正向端到端用录制型 provider，且其记录的是解析
    后的生效配置，不是未经解析的原值。
11. 报告：成功、失败、blocked 结局下诊断随终态作业落盘、重启后读取
    一致；`max_duration_ms` 中止的 timeout 同样是终态，诊断随该 job
    落盘，运行不再继续。进程在中止结算前崩溃则该作业按既有
    语义不恢复、诊断不伪造补记；volatile 模式下不落盘。旧作业读取不
    报错、不伪造；协议结果结构与字段集合逐字不变（有回归断言锁定）。
12. 原生字符串安全编码：含引号/反斜杠/换行的 unverified 值经 argv 与
    JSON 两条路径都不破格、不改值（专项用例）。

## 交付切片

三片在 release/v0.6 上连续交付、**统一随 v0.6 发布，切片之间不单独
发布**——切片 1、2 先改变请求行为、报告面与文案在切片 3 补齐，这是
已知的临时状态，不构成中间态的对外承诺。

1. **解析与绑定**：诊断记录（loader 旁路 + 快照）、运行时解析边界、
   factory 构造绑定；codex-cli 与 openai-compatible 编码 + 请求捕获测试。
2. **Gemini 与无通道语义**：gemini-api 编码（局部类型 + body 捕获）；
   无编码通道 transport 的生成前报告；unverified 失败策略落地。
3. **报告面与文案**：MCP `runtime_metadata` + 外层暴露 + 兼容性断言；
   CLI 汇总与报告小节；保存提示与模型指南措辞更新；v1/v2 集成验收。
