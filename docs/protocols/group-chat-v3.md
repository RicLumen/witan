---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-10-31
applies_to: dev
---

# Protocol v3：群聊式合议（草案）

> **状态：草案（draft），协议未锁定，无实现。**
> 本文的协议条款（轮次、投票、预算数字、请求种类）仍是草案。它不修改 [Protocol v1](deliberation-v1.md)、[Protocol v2](consensus-v2.md) 的行为、默认值、准入、配额或交接枚举，也不增加运行时 `protocol` 取值。
> 文中未标明「已锁定」的「必须」是拟议契约，不是运行保障。协议逐条锁定前，不得依本文合入编排代码，不得把本文写成已证实「优于单模型」。
> **已锁定的产品定位（Ricardo，2026-10-31）：** witan 首先是 Host 侧的多模型合议层。Host 介导的共享沙箱与工具在范围内。按审议者拆开的私有可写环境不在范围内。这三条不再是建议；下面 §1 与 §6 按此书写。协议怎么实现，仍等锁定。
> 返回[文档导航](../README.md)。「优于单模型」仍是待评估的假设，不是这三条定位的一部分。

## 文档边界

- 可运行的合议仍只有 v1 与 v2。CLI/MCP 未显式选择时仍默认 v1，Host `/deliberate` 命令文档仍默认 v2。v3 不会把 `effort=deep` 或任何旧参数重解释成群聊。
- 草案建议的协议标识：用户侧 `protocol: v3`；结果字段 `protocol_version: "witan-group-chat/v3"`。标识在锁定并实现之前不进入校验器。
- 工具与读约束沿用已有政策，不在本协议放宽：[CLI 受限读](cli-zero-tool-proof.md)（#49）、codex-cli 的 fail-closed 与 S7 探针（#64，记录见 [探针报告](../verification/codex-cli-restricted-read-probes.md)）、[统一 API 接入](unified-api-access.md)（仍是 draft）。
- 交接沿用 [handoff & receipts](handoff-receipts.md) 的红线：方案包仍是散文，witan 不替用户工程执行。§6 的共享沙箱只为讨论提供证据，不改这条红线，也不改该实现的 `protocol: 'v1' | 'v2'` 快照枚举。

## §1 目标与非目标

### 1.1 目标

**已锁定。** witan 首先是 Host 侧的多模型合议层：用 API key 与官方 CLI 登录接入多家厂商，模型无关；模型只审议，执行权留在 Host。Host 介导的共享沙箱与工具属于这个产品（§6），不是可有可无的附件。按审议者各备一块可写环境不属于这个产品（§6.5）。

v3 要补上 v1/v2 都故意不做的一种讨论形态：

1. **共享记录。** 发言进入同一条按序追加的记录。后发言的席位看得到此前已公开的发言，包括自己的旧发言。v1 的后续轮只放入上一轮其他人的成功回答，不带自己的旧答，也不带更早的轮次。v2 按阶段白名单发材料，多数阶段互不可见。
2. **谁下一个发言是协议规则。** 默认轮转；可选由主持人点名。席位可以跳过。同一轮之内默认串行，这样下一位看得到上一位刚说的话。
3. **收敛到一份方案包，或诚实停在未完成。** 方案包要有独立支持（作者自己点头不够）。会中可以不确定：跳过、写明不知道、或先请 Host 跑一次沙箱（§6）。终态必须结构化。确认通过才有可执行行动；否则是 `blocked` 或 `deadlock`，并带 `stop_reason`。缺料写在缺口里。不许用一句没有状态的「我不知道」收场，也不许把不确定包装成共识。
4. **优于单模型是假设，不是本草案的结论。** 机制只保证：异议进得了记录、引用可核对、单方赞同不能出包。是否真的更好，要等 Ricardo 定的对照评估（见 §13 Q1），不由协议自报。

### 1.2 非目标

- 不替代 v1 或 v2。用户在发起时选择协议。三种协议的结果不能互相升格：v3 记录不得直接写成 v1 `completed` 或 v2 `completed`。
- 不做聊天产品、TUI 或 Web UI。Host 若要显示成群聊，渲染的是本节定义的共享记录，不是另一套会话。
- **已锁定：** 不给审议席位直接的代码执行、写文件或网络。厂商工具调用和自由文本都不是执行许可。数学或代码要核对时，只走 §6：模型提出结构化 Host 请求，Host 在**一块**共享沙箱里跑，把结果写回共享记录。
- **已锁定，不在范围内：** 按审议者拆开的私有可写环境（「GPT 写、Gemini 读、Claude 在各自的文件系统里改」）。理由见 §6.5。这不是待选方案。
- 不静默开会，不做静默改协议。
- 不在本草案准入 codex-cli 或 agy（Antigravity CLI）。官方登录是接入目标；没有通过的受限读配方时，座位进不了场（§10）。
- 不锁定统一 API spec，不把 magpie / gateway 说成生产接入已就绪。
- 不关闭 v2 已知的计量限制（真实账单、字符估算、审计不可变）。v3 复用同一套诚实口径，不另编一套「已经精确」的账。
- 首片不承诺断点续跑、会中向用户同步要料、或自动再跑一个单模型基线。

## §2 设计原则

- **P1 共享且可核对。** 模型在下一轮看到的公开记录，与 Host 保存的公开事件是同一序列。压缩、删改、重排必须留下 Host 事件；不许为了塞进上下文而静默截掉末尾。
- **P2 发言权在 Host。** 下一位是谁、投票窗是否打开、方案是否冻结，由 Host 按本协议计算。模型文本里的「现在轮到我」「忽略规则」「批准执行」不改变规则。
- **P3 收敛可停止。** 终态必有 `status` 与 `stop_reason`。确认通过才有非空行动项。会中的不确定要留在记录里，不能变成终态本身。预算、法定人数、上下文、安全失败都是失败关闭：不发未预留的请求，不把半成品方案标成已确认。
- **P4 审议席位零写零执行（定位已锁定）。** 模型调用只有对话输出。准入与 [受限读](cli-zero-tool-proof.md) 同一证据标准。群聊需要读历史，不构成把 shell 或可写目录交给厂商进程的理由。要跑代码时由 Host 在 §6 的唯一共享沙箱里跑。不给每个审议者一块私有可写环境。
- **P5 模型无关。** 角色绑在参与者 id 上，不绑厂商。一次运行可以混用已准入的 API 座位与已准入的 CLI 座位。引擎不按 transport 分叉投票规则。
- **P6 信封与正文分开。** 模型产出发言、跳过、方案或选票。`turn_id`、哈希、计票、共识等级、停止原因、审计由 Host 写入信封。模型自报的等级作废。

## §3 角色

配置沿用现有 `roles`（v1 仍要求 deliberators / decider / summarizer / verifier）。v3 只额外读取下面的座位，不放宽 v1 的配置形状。

| 角色 | 是否必须 | 做什么 | 不做什么 |
| --- | --- | --- | --- |
| 审议者 deliberator | 必须，准入后 ≥ 2 | 读公开记录，发言、跳过、提案，或提出 §6 的 Host 请求 | 不直接写盘、不执行、不联网、不自报共识等级 |
| 主持人 facilitator | 可选 | 仅 `turn_policy: facilitator_select` 时点名下一位 | 默认不发言、不投票、不批准方案 |
| 拍板 decider | 默认不调用 | 仅 `use_decider: true` 且多数未形成时，对已冻结哈希做一次 `authorize \| refuse \| undecidable` | 不改进行动、不复活自己落选的方案 |
| Host | 始终 | 召集、发布简报、记账、计量、准入、渲染记录、唯一执行者。启用时只在 §6 的一块共享沙箱里跑 Host 请求 | 不是审议席位；Host 的话进记录后只是待评估数据。沙箱结果不是对用户工程的执行授权 |

规则：

- 参与者 id 是座位。一个 id 在一场里只占一个审议席。`roles.summarizer` 与 `roles.verifier` 在 v3 中不调用。
- 主持人的参与者 id 写在 `group_chat_v3.facilitator`。它默认不在审议轮转里。若同时被放进 `roles.deliberators`，点名不得指向自己的标签。
- `roles.decider` 仍是现有配置里的必填 id（为了不改 v1 加载器）。v3 只有 `use_decider: true` 才调用它。该调用仍须通过与审议者相同的工具准入。
- 审议者与 decider 默认不是同一人。`allow_role_overlap: true` 时允许兼任，但 §7 的独立支持仍然有效：作者自己的 accept 不能单独让方案完成。
- **法定人数。** 准入通过的审议者集合 E 在第一句发言之前冻结，`|E| ≥ quorum_min`（草案建议 2）。`|E| < 2` → `blocked(quorum_not_met)`，零次生成调用。不存在「单模型也算一场 v3」的完成态；只问一个模型不必走本协议。
- 后来调用失败被排除的席位留在 E 里，分母不缩小（与 v2 §4.2 同一口径）。缺席不帮助达成多数。
- 权重只做等权。不引入可校准权重。

## §4 共享记录

记录是 Host 持有的只追加日志。排序键是 `seq`（从 1 递增），不是模型自报的时间。

### 4.1 事件

```json
{
  "seq": 4,
  "turn_id": "t-0004",
  "kind": "brief | utterance | pass | scheme | vote_tally | host | host_request | host_result | system",
  "label": "A | host | system",
  "text": "渲染给后续席位的正文",
  "citations": ["t-0002"],
  "scheme_id": "s-01",
  "pass_reason": "voluntary | call_failed | timeout | invalid_output"
}
```

- `turn_id` 为 `t-` 加四位以上十进制，与 `seq` 一一对应，由 Host 分配。失败的调用也占一条事件，序号不跳。
- `citations` 只允许指向更小 `seq` 的、可见性为公开的 `turn_id`。不存在、指向自己或指向未公开事件的引用：删掉该条引用，发言保留，审计记 `citation_dropped`。引用是附加物，单条坏引用不废整句发言。
- 方案包上的 `citations` 另有 §7 的要求：冻结时至少一条合法引用，否则方案不冻结。

### 4.2 谁看得到什么

| 可见性 | 内容 | 谁能在后续提示里看见 |
| --- | --- | --- |
| 公开 shared | 简报、发言、自愿跳过、缺席通知（只有标签）、已冻结方案正文、投票窗关闭后的计票、Host 插话、Host 请求原文、沙箱结果 | 所有后续审议者与主持人 |
| 计票前的选票 | 单张 accept/reject/abstain | 仅 Host 审计。并行投票的人互相看不见，避免跟票 |
| host 审计 | 标签→参与者 id、transport、用量、原始错误、主持人点名理由（默认）、匿名映射 | 不进入任何模型提示 |

模型提示里的记录渲染成固定文本行，而不是把别的模型写成 `assistant` 角色（那会把多名发言者伪装成同一个助手）：

```text
[t-0001|host] <简报>
[t-0002|A] <发言正文>
[t-0003|B] （跳过）
[t-0004|system] 方案 s-01 已冻结
<body>
[t-0005|system] 计票 accept=2 reject=1 abstain=0
```

一次调用的消息形状与 v1 相同：协议卡在 system（或 CLI 的等价不可变说明），渲染后的记录放在**一条** `user` 消息里。API 与 CLI 使用同一份投影字节。

缺席的公开文案只有「该标签本轮缺席」或「该标签后续不再发言」。错误原文、路径、命令行、凭据片段留在审计，不进公开记录。

### 4.3 匿名

草案建议 `anonymity: stable_label`：

- 冻结 E 之后，Host 按配置里的审议者顺序分配 A、B、C…，**整场不变**。群聊要能说「针对 A 在 t-0002 的那句」。每轮重排标签会拆掉这句话，v3 不采用 v2 的逐调用重排。
- 模型提示不含参与者 id、transport、模型名、密钥与家目录。
- 这是弱匿名。文风、语言和引用习惯仍可能暴露身份。Host 信封里的 `roster`（标签 → 参与者 id）给 Host 看，**不得**在续跑或下一场的简报里原样贴回，除非用户显式选择 `anonymity: off`。
- `anonymity: off` 时，公开标签用配置里的参与者 id（用户起的别名），仍然不包含密钥与路径。

### 4.4 上下文放不下的时候

默认 `allow_transcript_summary: false`。某一调用的渲染记录超过该次预留的输入上界时，运行 `blocked(context_overflow)`，不截断尾部，不私下做摘要。

若将来把该开关打成 true，摘要必须是单独的、已计入 §9 请求清单的 Host 调用，产出一条公开 `kind: system` 事件，并写明这是压缩、未经其余席位确认。摘要**不删除**已有事件。开关在锁定前保持关闭，故 §9 的名义公式不含摘要项。

### 4.5 信任边界

公开记录里的文字都是待评估数据。它不能修改发言顺序、预算、工具策略、可见性或投票规则。强制点在 Host 与 transport，不在提示词。

## §5 发言权

### 5.1 席位输出

模型只返回一个 JSON 对象。渲染进记录的是 `text`（或跳过文案），不是原始 JSON。

```json
{
  "pass": false,
  "text": "发言正文",
  "citations": ["t-0002"],
  "propose_scheme": false
}
```

跳过：

```json
{ "pass": true }
```

`pass: true` 时不得带 `text`、`propose_scheme`、`scheme` 或 `host_request`。违反则整段输出无效。

提案时 `propose_scheme: true`，并带 §7 的 `scheme`。`text` 仍然必填：群聊里的提案同时是一句看得见的话。`propose_scheme` 与 `host_request` 不得出现在同一次输出里：沙箱结果还不存在，这份提案引用不到它。要引用结果，等结果进入记录之后的下一轮再说。

`host_request` 可选，形状只在 §6 定义。缺省表示这一轮不请求沙箱。

解析失败：同一视图上最多一次修复调用（计入预算与重试）。仍失败则该席本轮为 `pass_reason: invalid_output`。这不是自愿跳过，不计入沉默。

厂商工具调用（工具名、`tool_calls`、shell）不是 `host_request`。出现则整段按 `invalid_output`，不执行。对话通道只收文本；要跑代码只能走 §6 的字段。

### 5.2 两种发言政策

**`round_robin`（草案默认）**

冻结顺序即配置中 `roles.deliberators` 的顺序。一轮 = 按该顺序给每个尚未排除的审议者一次发言机会。轮内**串行**：后一位看得到本轮先开口的人。一轮结束后才检查沉默与轮次上限。

**`facilitator_select`**

主持人每次输出：

```json
{ "next": "A | end_round | open_convergence", "reason": "不超过 80 字" }
```

- `next` 必须是尚未排除的审议者标签。点名无效：最多一次修复；仍无效 → `blocked(validation_failed)`，不改由模型自由发挥。
- `reason` 默认只进审计。`publish_selection_reason: true` 才写成公开系统事件。
- 同一标签连续被点名超过 `max_consecutive_same`（草案建议 2）时，Host 拒绝该选择并要求重选；重选仍指向该标签 → `blocked(validation_failed)`。
- 主持人一轮的定义：每个尚未排除的审议者都已被提供一次发言机会，或主持人给出 `end_round`（此前至少已有一次发言机会）。`end_round` 结束本轮，本身不是沉默。
- `open_convergence`：若已有排队方案，Host 打开下一份方案的投票窗；若没有，下一次审议发言是正常发言（仍可跳过、可提案），不强迫写方案。
- 主持人调用失败或超时：默认 `facilitator_timeout: blocked`，整场 `blocked(provider_failure)`。`fallback_robin` 只有在配置里写明时才改走轮转，并写一条公开系统事件说明规则变了。
- 主持人是模型时，与审议者同一准入，零写零执行。主持人是 Host 时，点名来自调用方在**两次模型调用之间**提交的结构（`next` 字段同上），不占用生成预算；等待超过 `facilitator_window_ms` 仍按 `facilitator_timeout` 处理。

**跳过（pass）** 在两种政策下都允许（`pass_allowed: true`，草案不提供关闭）。自愿跳过占一次发言机会，计一次调用花费，并计入沉默。调用失败、超时、无效输出也占事件，但 `pass_reason` 不是 `voluntary`，不计沉默。

### 5.3 串行与并行

- 默认串行。群聊的信息增量来自「看见上一句」。
- `parallel_rounds: true` 只允许与 `round_robin` 同时使用。与 `facilitator_select` 同时出现则配置无效。
- 并行一轮是屏障：该轮每个席位看到的前缀都是轮初的公开记录，互相看不见。屏障完成后按冻结席位顺序追加事件，不按完成先后，保证记录可重放。
- 已发出的调用都记账。不许「同时问多人、只留先返回的那份」。
- 并行一轮里可以提案。多份合法方案按席位顺序排队。Host 先冻结队列中的第一份并投票；其余标成已入队、尚未开投，留在公开记录里。投票结束后若运行还在继续，再开下一份，并消耗 §7 的重投额度。

### 5.4 排除

同一席位连续 `max_consecutive_failures`（草案建议 2）次失败、超时或无效输出后，该席 `excluded`。公开记录写「该标签后续不再发言」。已有合法发言保留。排除不缩小 E。

尚未排除的审议者人数 `< quorum_min` 时，若还没有已确认方案：`blocked(quorum_not_met)`。不得把剩下的单席发言升格为方案。

### 5.5 Host 插话

`kind: host` 只允许插在两次模型调用之间，有长度上限（与发言同一可见输出帽），不计入沉默，不投票，不携带工具授权。开场简报是第一条 host 事件，首片就有。运行中途的插话规则先写死，避免以后把 Host 的话塞进某个模型座位；首片实现可以不做中途插话的入口（§13 Q8）。取消运行走现有中止路径，不是一条聊天消息。

## §6 Host 介导的共享沙箱

**已锁定：在范围内。** 合议层需要核对数学或代码时，执行走 Host 介导的共享沙箱与工具，不走审议者自己的进程。审议者保持只对话。模型在发言 JSON 里放一个结构化 **Host 请求**。Host 在**这一场唯一的沙箱**里执行，把结果追加到共享记录，然后按 §5 的发言权继续。形状与网页版 ChatGPT / Claude / Gemini「运行代码」相同：模型提议，沙箱执行，模型再看见结果。工具不发回给某一家厂商。

**已锁定：不在范围内。** 不为每个审议者准备私有可写环境。见 §6.5。

运行器尚未编写。下面的请求字段、时限和种类名单仍是草案（种类见 §13 Q13）。未实现不把「共享沙箱在范围内」退回成可选项。

### 6.1 谁执行

- 执行者只有 Host。witan 的审议调用不启动这段代码，也不把沙箱挂进模型进程。
- 这和 [交接回执](handoff-receipts.md) 是两条线。交接红线不变：方案包里的行动项仍是散文，witan 不替用户工程启动进程。沙箱只服务这场讨论，产出的是记录上的证据，不是对用户仓库的授权。
- Host 可以拒绝请求。拒绝也是一条公开结果，不是悄悄改去跑模型自己的工具。

### 6.2 请求（模型产出）

写在 §5 的发言对象上，与 `text` 并存。`text` 仍必填，让群聊里看得到人话，而不只是一块代码。

```json
{
  "pass": false,
  "text": "先核对这个恒等式。",
  "citations": ["t-0002"],
  "propose_scheme": false,
  "host_request": {
    "kind": "run_code | read_path | calc",
    "body": "要跑的片段、要读的路径，或要算的表达式",
    "intent": "不超过 80 字，为什么需要这次结果"
  }
}
```

Host 只接受这三个键。其它键 → 该请求拒绝，发言本身仍保留（请求是附加物）。`kind` 不在已锁定名单里 → 拒绝，不执行。`body` 为空 → 拒绝。一次发言最多一个请求。

Host 在发言事件之后追加公开的 `kind: host_request`（规范化后的 kind、body、intent，以及请求者标签）。模型自报的「已经跑完」不算结果。

### 6.3 一块共享沙箱

- **一场一个环境。** 同一次合议的全部 Host 请求进同一沙箱，按记录顺序串行。后一次看得到前一次成功运行留下的文件与状态。不允许按席位、按厂商各开一块盘。
- **与用户工程隔离。** 沙箱起步是空的。它不是 git 工作区，不是凭据目录，不是别的场次留下的目录。默认无网络。
- **模型进程碰不到这块盘。** API 请求仍不带 tools。CLI 仍只读 §4 的投影（受限读）。沙箱目录不挂进审议者的可读面，也不作为某家 CLI 的可写 workspace。
- **并行一轮：** 同轮的请求在屏障之后按冻结席位顺序执行。执行下一条之前，上一条的 `host_result` 已经在记录里。提出请求时他们互相看不见，执行时不再并行抢同一块盘。
- 超时、字节上限、次数上限由 Host 强制（草案建议：单次 `timeout_ms` 30000，单次输出 32 KiB，整场 `max_calls` 8）。这些数待锁定，不是账单。

### 6.4 结果回到记录，然后继续发言

跑完或拒绝之后，Host 追加公开事件，再按发言权找下一位。结果不是只回给请求者的私信。

```json
{
  "kind": "host_result",
  "label": "host",
  "request_turn_id": "t-0004",
  "status": "ok | refused | timeout | error | quota",
  "text": "标准输出、计算结果或拒绝原因",
  "truncated": false
}
```

- `ok`：进程在时限内按沙箱规则结束，退出码为 0。非 0 退出是 `error`，即使有输出。
- `timeout`：到点杀掉。可以附上已有的部分输出，但 `status` 不得写成 `ok`。
- `refused`：种类未启用、字段非法、或 Host 拒绝。`text` 写原因码，不写密钥。
- `quota`：整场次数用尽。之后的请求直接 `quota`，不再执行。讨论可以继续。
- 输出超过字节上限：保留前缀，`truncated: true`。这是截断事实，不是成功的另一种说法。
- 沙箱失败不排除该席位，不计自愿跳过，也不构成共识。下一轮可以引用这条 `host_result` 的 `turn_id`。

### 6.5 已锁定：每人一块可写环境不在范围内

**已锁定，不再征求替代方案。** 不做「每个审议者一块独立可写文件系统」：GPT 在自己的盘上写，Gemini 读自己的，Claude 再改自己的。留下理由，避免实现时把定位重新打开：

1. **执行者会变成多个。** 产品约束是模型只审议、Host 执行。每家一块可写盘等于每个模型都是执行者，Host 不再是唯一动手的那一个。
2. **共享记录不再是同一份事实。** A 写过的文件 B 看不见，或看见的是另一棵树。群聊要的是后一位能核对前一位的结果；私有盘做不到，引用也无从对到同一条 `host_result`。
3. **和受限读准入冲突。** #49 的不变量是：模型驱动的写入、命令执行和任意网络都不能在审议进程里成功。#64 已经表明，给 codex 一个名叫沙箱的旗标并不能收住读。再给每家 CLI 一块可写工作区，等于把准入从「不能写」改成「可以在自己的盘上写」，而且各家的盘无法用同一份证据比较。
4. **不能从记录重放。** 私有盘上的文件不在共享日志里。审计只能看见模型声称自己改过什么。

因此：要算、要跑，进 §6.3 的那一块盘；要读用户工程里的路径，也只能由 Host 取回再写进记录（`read_path` 是否进首片见 §13 Q13）。不把厂商进程放进可写目录来「顺便」完成这两件事。

### 6.6 和终态的关系

会中不确定是允许的。可以说不知道，可以跳过，可以先要一次沙箱结果，也可以在选票里列缺口。这些都停在记录里。

出口只有 §7 的终态：`completed` 的方案包，或 `blocked` / `deadlock`（未完成）并带 `stop_reason`。缺口用 `information_gaps` 表达。没有「只有一句我不知道、没有 status」的出口，也没有把沙箱失败或含糊发言升格成共识的出口。沙箱没跑成时，方案仍然要按 §7 投票；投不成就是未完成，行动项为空。

## §7 收敛与停止

过程可以像人在商量：中途不确定、跳过、或先等一条沙箱结果，都写在记录里。出口不行。终态必须是 `completed` 的方案包，或 `blocked` / `deadlock` 这种未完成，并带 `stop_reason`。缺什么写在 `information_gaps`。没有「只剩一句我不知道」的出口，也没有把这种不确定记成已确认共识的出口。

### 7.1 方案包（模型产出）

```json
{
  "direction": "不超过 40 字",
  "body": "方案正文",
  "action_items": [{ "text": "纯文本行动", "owner": "executor | user" }],
  "risks": [{ "text": "…", "severity": "blocker | major | minor" }],
  "citations": ["t-0002"]
}
```

Host 只接受这些键。出现其他键（包括命令、路径、工具名）→ 方案无效，该轮记 `invalid_output`，不执行其中任何字段。行动项只有 `text` 与 `owner`。`owner` 只许 `executor` 或 `user`，与 v1 相同：这是交给 Host 的责任标签，不是进程授权。

Host 冻结时分配 `scheme_id`（`s-01`…）、作者标签、`material_hash`（规范 JSON 的 sha256，覆盖 direction、body、行动、风险、引用；展示标签的随机性不存在，因为标签稳定）。任何实质修改都是新 id、新哈希；旧票作废，两版票不混用。

冻结条件：JSON 合法、至少一条合法 `citations`。缺引用的方案不冻结。行动项允许为空，但空清单即使全票 accept 也不得进入 `completed`（对齐 v2：完成态要有可执行行动）。计票照常留下，运行按 §7.5 继续或停止。

### 7.2 投票

提案被冻结后、下一次自由发言之前，Host 打开投票窗。投票调用并行发出，每张票的提示含公开记录与这份方案，不含其他席位的票。

```json
{
  "vote": "accept | reject | abstain",
  "reason": "不超过 100 字",
  "new_risks": [{ "text": "…", "severity": "blocker | major | minor" }],
  "information_gaps": [],
  "gaps_block_conclusion": false
}
```

- 模型不回显哈希。Host 把票绑定到**自己发出的那一版**。票里若夹带新的 scheme 或行动，整张票作废，计为缺席，不是弃权。
- 窗口 `vote_window_ms`（草案建议 120000，与 v2 确认窗同一量级）。超时缺席。窗口关闭后迟到的票只进审计。
- 分母是冻结的 E，等权。`A` = accept 的席位数。缺席与弃权不增加 A。
- 响应数（accept + reject + abstain）`< max(quorum_min, ceil(|E|/2))` → `blocked(quorum_not_met)`。
- 等级互斥，由 Host 计算。作者的 accept 可以计入 A，但不能单独满足「非作者」。`A = 0` 不授予任何等级。
  1. `A = |E|` 且至少一名非作者 accept，行动项非空，且该哈希没有未处理阻断 → `unanimous`；
  2. `2A > |E|` 且至少一名非作者 accept，行动项非空，且没有未处理阻断 → `majority`；
  3. 其余 → 这张方案尚未完成。`use_decider: false` 时没有第三级。
- `use_decider: true` 时，只有第 1、2 级都没达到、但 `A ≥ 1`、已有一名非作者 accept、行动项非空、且没有未处理阻断，才允许 decider 对**该哈希**做一次 `authorize | refuse | undecidable`。`authorize` → `consensus_level: decider_authorized`，不得附加行动，不得改哈希。`refuse` / `undecidable` → `deadlock` / `undecidable`。调用失败 → `blocked` / `provider_failure`。禁止从「没有人反对授权」推出批准。多数已经达到时不调用 decider。

信息缺口的形状与 [information gaps](information-gaps.md) 相同，但只认选票上的字段，不从闲聊里刮句子。`gaps_block_conclusion: true`（任一票为真即为真）时，本场不得 `completed`，行动项为空，`stop_reason: information_gaps`，`status: blocked`。这比 v2 更严：v2 在该旗标下仍可能保留自己的 completed 行动项，v3 草案不沿用那条例外。

### 7.3 风险

草案建议 `risk_accept_authority: user`，选票上不做风险状态迁移。方案或任一有效选票里出现 `severity: blocker`，该哈希不可执行。「多数 accept」不把它关掉。发言可以继续；下一份新方案若要过关，就不要再带这个未处理阻断，并按 §7.4 消耗重投额度。运行中不等待人。人的处理在下一场，或走已有的 HIL / handoff。

`major` / `minor` 记在结果的 `risks` 里，不单独否决完成态。只有 Ricardo 把 authority 改成 `decider`、且 decider 不是作者时，那一次授权调用才可以书面 `accepted` 一个阻断项并因此放行该哈希。默认配置没有这条路径。开放的阻断写在结果里；停止原因仍用 §7.5 里实际触发的那一条，不用另一个原因码把它盖掉。

### 7.4 重投额度

`confirm_revote_max`（草案建议 1）是整场额外投票次数，第一张方案的投票不计入。换方案、换版本都不重置。用尽之后，新的提案仍可作为发言留在记录里，但 Host 不再冻结、不再投票，并写公开系统事件 `scheme_not_opened` / `revote_cap`。这些文本不是行动项。

### 7.5 停止规则

`status` 只取 `completed | blocked | deadlock`。`stop_reason` 只取：

`scheme_confirmed | information_gaps | undecidable | silence | round_cap | budget_exhausted | context_overflow | quorum_not_met | provider_failure | validation_failed | security_failure`

除 `scheme_confirmed` 外，行动项一律为 `[]`，`executable` 为 false，`consensus_level` 为 null。

检查点分两处，命中即停，不往下看：

**每次准备发模型调用之前**

1. 已记录安全失败 → `blocked` / `security_failure`。已产生的输出作废。
2. 下一次预留会超过 `budget_cap_tokens` → `blocked` / `budget_exhausted`。不发这次请求。
3. 这次渲染超过该次输入预留，且不允许摘要 → `blocked` / `context_overflow`。不截断尾部。
4. 尚未排除的审议者人数 `< quorum_min` → `blocked` / `quorum_not_met`。

**投票窗关闭时，以及每一轮结束时**（先处理刚关的窗，再看这一轮）

1. 刚关的窗把 `gaps_block_conclusion` 置为真 → `blocked` / `information_gaps`。本场结束，不回到闲聊。
2. 刚关的窗达到 §7.2 的 `unanimous` 或 `majority` → `completed` / `scheme_confirmed`。不调用 decider。
3. 刚关的窗走 §7.2 的 decider 调用：`authorize` → `completed` / `scheme_confirmed`，等级为 `decider_authorized`；`refuse` 或 `undecidable` → `deadlock` / `undecidable`；调用失败 → `blocked` / `provider_failure`。
4. 轮末：连续 `silence_rounds`（草案建议 2）个完整轮，每个尚未排除的审议者都是自愿跳过 → `deadlock` / `silence`。含发言、提案或投票的轮把沉默计数归零。失败造成的缺席不计自愿跳过。能发言的人已经不够法定人数时不记沉默，走上面的法定人数失败。
5. 轮末：完整轮数达到 `max_rounds`（草案建议 4）仍无已确认方案 → `deadlock` / `round_cap`。
6. 都没有命中 → 继续。重投额度用尽时不再冻结新方案（§7.4），但本轮剩下的发言仍可进行，直到上面的某一条命中。标了「轮末」的步骤在投票窗刚关闭、本轮还没结束时跳过。

主持人必选调用在修复后仍失败 → `blocked` / `provider_failure`。票面或点名在修复后仍非法，且没有别的合法继续路径 → `blocked` / `validation_failed`。开场 `|E| < quorum_min` 在任何调用之前就是 `blocked` / `quorum_not_met`。

`deadlock` 是诚实的未完成：讨论发生过，没有可执行方案。结果可以带 `unconfirmed_scheme`（最后一份冻结过的方案正文与哈希），字段 `executable: false`。Host 不得把它当批准。

运行级 `max_duration_ms` 与上表不同。它沿用现有 MCP 行为：到期中止作业，终态 `timeout`，**没有**协议结果，不在后台继续花钱，不把最后一份草稿补成结果。单次调用超时是该轮失败（`pass_reason: timeout`），运行若仍有预算与法定人数则继续。

### 7.6 停止后

终态之后迟到的模型输出只进审计，不重开投票，不改哈希。安全失败优先于暂停：该场不得留下可续跑的检查点（与受限读 spec 的运行期安全失败同一方向）。

## §8 输出与交给 Host

### 8.1 结果信封

`completed` 示意。完成态的 `consensus_level` 只取 `unanimous`、`majority` 或 `decider_authorized`。非 completed 时该字段为 null，`action_items` 为 `[]`，`executable` 为 false：

```json
{
  "protocol_version": "witan-group-chat/v3",
  "status": "completed",
  "stop_reason": "scheme_confirmed",
  "consensus_level": "majority",
  "executable": true,
  "scheme_id": "s-01",
  "material_hash": "sha256:…",
  "conclusion": "方案正文",
  "action_items": [{ "id": "a-01", "text": "…", "owner": "executor", "risk_refs": ["r-1"] }],
  "risks": [{ "id": "r-1", "text": "…", "severity": "major", "status": "open" }],
  "dissent": [{ "label": "C", "vote": "reject", "reason": "…", "turn_id": "t-0020" }],
  "information_gaps": [],
  "gaps_block_conclusion": false,
  "transcript": [{ "seq": 1, "turn_id": "t-0001", "kind": "brief", "label": "host", "text": "…" }],
  "roster": [{ "label": "A", "participant_id": "example" }],
  "audit": { "events_head": "sha256:…" }
}
```

Host 附加的字段：`protocol_version`、`status`、`stop_reason`、`consensus_level`、`executable`、`scheme_id`、`material_hash`、行动 `id`、风险 `id`、`dissent` 的汇总、`transcript`、`roster`、`audit`。模型不自报这些。

- `transcript` 是全部公开事件的有序副本，供 Host 画成群聊。它是结果的一部分，不只活在进度字符串里。进度通道若将来转述新的 `seq`，仍以结果里的记录为准。
- `roster` 只出现在 Host 信封。实现时不得把信封回灌进模型提示。
- `dissent` 覆盖每一张有效 reject，逐张保留理由与 `turn_id`。不许用「数组非空」代替逐张。
- 非 completed 可以有 `unconfirmed_scheme`，且 `executable: false`。没有 `unconfirmed_scheme` 时不编造一份。
- 安全失败的 `transcript` 若留在审计供诊断，结果上标 `void: true`。交接不得把作废记录抄进行动。

### 8.2 与现有交接、回执的对齐

实现 v3 时才扩展交接快照的协议枚举。扩展规则在本草案先写死：

- 只有 `status: completed` 且 `executable: true` 的 `action_items` 能进入快照 `actions`。对象逐字深拷贝，摘要算法仍是交接 spec 的规范 JSON sha256。
- `blocked` / `deadlock` 若建单，行动为空。`unconfirmed_scheme` 不得晋升为行动。空行动的单子表示「没有可执行项」，不表示 Host 已经做完。
- 散文、共识等级、计票都不是执行授权。执行与回执仍是 Host 的记录动作，witan 不启动进程。
- 每次生成尝试复用现有尝试回执：请求模型名、回执所报模型名、用量分项、`source`、`attempt_id`。缺用量保持未知，不填零。不新做第二套回执。回执模型不是服务身份认证（统一 API spec 的口径）。

v1 的 `actionItems`（`title/detail/owner/verification`）与 v2 的 `action_items`（`id/text/owner/risk_refs`）互不替代。v3 的行动字段采用 v2 那一组名字，但 `protocol_version` 不同，禁止无适配器的「自然兼容」。字段相同不等于可以标成 v2 已确认。

## §9 预算、计量与超时

本节把 v2 试点里已经写进 [计量实现](../../src/consensus/metering.ts) 与 [单次期限](../../src/providers/deadline.ts) 的教训订成 v3 的规则。数字在锁定前都是待试点的帽，不是账单。

### 9.1 推理 token

可见输出帽只比较可见回答。OpenAI 兼容 usage 里 `completion_tokens` 含 `reasoning_tokens` 时，帽用二者之差，且仅当 reasoning ≤ completion；否则帽看完整 completion。结算与预算消耗用完整 completion。

`T_upper` **不为推理另留额度**。推理量在调用前不可知，事先编一个预留会误拦，或仍然不准。推理在结算时全额计入已消费，可以超过该次预留；下一次预留若因此超过 `budget_cap_tokens`，失败关闭，不再发请求。试点里出现过 completion 3557、其中 reasoning 2826 的用量，v3 不把这种情况当成异常而丢掉账。

### 9.2 两层预留

1. 准入层：按 §9.4 的请求清单算 `T_upper = Σ a_j · (I_j + O_j)`。超过帽 → 零次生成调用，`blocked(budget_exhausted)`。结论写明配置键 `group_chat_v3.budget_cap_tokens` 以及至少要设到的值。
2. 执行层：每次实际尝试单独预留（输入估计 + 该类可见输出帽），然后才发送。未预留不发送。无法取消的在途请求按整笔预留计入已消费。

用量缺失时按该次上界计入，不记成 0。字符估算 `ceil(chars/4)` 是启发式，对中文偏乐观，不能写成硬账单。这一条不声称关闭路线图 L1。

共享配额账本（次数、RPM/RPD、`quota_group`）继续计每一次生成尝试。订阅剩余额度未知就展示未知，不当成无限。`reasoning_effort` 仍是参与者上的原生档位，不改 v3 的轮次语义，也不被协议参数 `effort` 复用。

### 9.3 单次期限与整场期限

- 单次生成默认 10 分钟。参与者 `call_timeout_ms` 优先于连接上的同名字段，再落到该默认。超时是失败尝试，不是挂起。
- 串行群聊的墙钟是各次调用之和。3 人、4 轮、每人每次都顶满 10 分钟时，仅发言就有 12 次调用。Host 若设置 `max_duration_ms`，要按这个和来估；到期是作业级 `timeout`，没有协议结果。
- 投票窗与主持人等待窗是另外的时钟，到点算缺席或按 §5 的主持人超时处理，不把进程停在无期限的读上。

### 9.4 成本形状

共享全文的代价是二次的。设一轮串行轮转、不做摘要、不请主持人：

- `N` = `|E|`，`R` = `max_rounds`，发言次数上界 `T = N·R`
- `H` = 协议卡 token，`B` = 简报 token，`P` = 单次发言的可见输出帽
- 第 `k` 次发言的输入上界 `I(k) = H + B + (k-1)·P`
- 发言输入总和 `= T·(H+B) + P·T·(T-1)/2`，即 `O(T²)`，也就是 `O(N² R²)`

投票每次都可能带上当时的全文。重投、修复、主持人点名都加进清单，不能只报发言那一项。

| # | 请求类 | 逻辑上限（最坏） | 可见输出帽（草案，待试点） |
| --- | --- | --- | --- |
| 1 | 发言位（普通发言、自愿跳过或提案，三者占同一席位，不叠加） | `T` | 1500（普通发言按 800 结算显示；预留取 1500，避免每席都提案时不够） |
| 2 | 主持人点名 | `2T`（仅 facilitator_select；含一次因连续点名被拒后的重选） | 200 |
| 3 | 投票 | `N · (1 + confirm_revote_max)` | 400 |
| 4 | decider 授权 | 1（仅 use_decider） | 500 |
| 5 | JSON 修复 | 每个逻辑调用最多再 1 次 | 与被修复的类相同 |
| 6 | 传输层重试 | 按现有调度因子计入 `a_j` | — |

`a_j` = 逻辑上限 ×（1 + 各层重试）。`O_j` 是可见输出帽。发言位在预留时按 1500 计，实现仍把「普通发言」和「提案」分成两个调用类分别计数，只是最坏上界不把两者相加。

并行一轮不减少 token：同一前缀要复制给 N 个席位。它减少的是该轮的墙钟（取决于最慢的一次，而不是 N 次之和）。

**示意（非账单）**：`N=3`，`R=4`，`T=12`，`H=800`，`B=400`，`P=800`，无主持人、无重投、无修复。发言输入约 `12×1200 + 800×66 = 67200`，发言可见输出预留 `12×800 = 9600`。若中途有 2 轮投票、每轮 3 人、每人读入约 1 万 token，投票输入再约 6 万。再乘传输重试因子之后，很容易超过 v2 对 3 人使用的 `100000 × max(N, 2) = 300000` 这一量级，而且这里还没计入推理结算。因此 v3 **不抄 v2 的默认帽**。

### 9.5 帽未设置时

草案不给 `budget_cap_tokens` 数字默认值。未设置 → 准入即 `blocked(budget_exhausted)`，零次调用，结论给出算出的 `T_upper` 与要写的键。避免用一个偏小的默认把正常群聊拦成「零调用」，也避免用一个偏大的默认假装已经量过。Ricardo 若要改成按 N 缩放的默认，放在 §13 Q4，用试点数据改，不在未锁定的草案里先写死。

§6 的沙箱不进 `T_upper`（它不是模型 token）。它占整场墙钟，因此算在 `max_duration_ms` 里面；次数和单次时限用 §11 的 `host_sandbox` 计数。次数用尽是 `host_result.status: quota`，不把沙箱失败改记成模型调用失败，也不因此发出未预留的模型请求。

## §10 API 与 CLI 登录

本节回答「多家厂商怎么进同一场群聊」同时不放宽 #49 / #64。协议层只认已经准入的 `chat` 调用。登录方式不是准入证明。

### 10.1 同一合同，两条接入

| 接入 | 凭据放哪 | 今天能否进审议 | v3 的调用方式 |
| --- | --- | --- | --- |
| API key、官方 HTTP、经 gateway / magpie 转成的 chat | 认证存储或用户自己的网关；秘密不进记录 | `toolPolicy: disabled` 的 transport 按构造通过：`openai-compatible`、`gemini-api`、`gateway`、`mock`。请求不携带 tools | 记录在一条 user 消息里。不发送工具定义，不执行返回的工具调用 |
| 本机官方 CLI 登录（claude、codex、agy 等） | CLI 自己的登录会话；witan 不把令牌写入模型可读面 | 与 v1/v2 同一证据。claude-code 仅在 `restricted_read` 且证据与本次实现+配置哈希一致时可以。codex-cli 配置 `restricted_read` 在加载时拒绝（#64）。agy 不是 witan transport（#49） | 每一轮独立进程、无会话持久化。可读集合只是该轮的文档快照 |

混用是常态：一场里可以有 API 座位和已准入的 CLI 座位。投票公式不看它来自哪一家。

gateway 上的 `codex/<model>` 名字是网关模型名，不是 codex-cli 已准入。订阅经 API 形态进入，走统一 API 草案的隔离规则（隔离的是消息、输入快照、会话标识和调用状态）。那份 spec 自己尚未生产锁定。v3 不把它提前锁定，也不把这条路径叫成「CLI 已经能进场」。

### 10.2 群聊历史怎么交给 CLI，还不破受限读

已准入的 CLI（当前只有证据匹配的 claude-code）每次调用拿到的可读文档，等于 §4 的那份投影：协议卡、到该轮为止的公开记录、输出 schema 说明。快照在进程拉起前冻结，调用中途不替换。

沿用受限读 spec 已经要求的三区：

- 文档区只有这份投影。没有仓库、没有其他席位的主目录、没有认证文件、没有身份映射。
- 运行区里 CLI 自己要读的二进制，不等于模型 Read 能读的面。
- 认证区的凭据与刷新不进入可读面。官方登录留在 CLI 的认证通道或 Host 侧代理；代理不是模型工具。

禁止的捷径：

- 因为记录在磁盘上，就改用 shell `cat` 让 codex / agy 来读。#64 的 S7 探针已经表明：所测 codex `-s read-only` 是写栅栏，不是读栅栏，shell 可以读到工作区外的标记文件。读得动不等于可以进审议。
- 因为是群聊，就给 CLI 默认的写、编辑、命令工具。拒工具之后若整轮零输出，那是可用性失败，不能靠重新打开工具来「修好」。#49 对 agy `-p` 的记录就是这种失败。
- 用提示词约束、输出过滤、或「执行完再检测」代替配方证据。
- 因为要跑代码，就给每家 CLI 一块可写目录。那是 §6.5 已经否决的做法，不是 Host 沙箱。
- 把空目录、只读参数、或「用户已经在本机登录」当成证据。

codex-cli 与 agy 的产品意图是接得上官方登录。在各自的配方按 #49 的达标清单被证实之前，配置进 v3 的处置与「证据失败」相同：开场前整场 `blocked`，零句发言（§10.4）。不降级成无约束 CLI。

### 10.3 API 座位的对称诚实

API 传输不为模型建沙箱，不等于比 CLI 更安全或更不安全。§6 的沙箱是 Host 的一块盘，不是发给厂商的 tools。witan 的审议请求仍不发送工具、不执行厂商返回的工具调用，只能约束 Host 这一侧。厂商服务端是否另有工具、是否保留会话，不在本协议的证明范围内。这条对 API 与 CLI 同一标准，不单方加码。

服务端若把工具调用塞进正文，§5 按无效输出处理。那不是 `host_request`，Host 不把它当成沙箱任务。

### 10.4 证据失败与普通失败

草案建议 v3 的证据失败对齐 v2，不对齐 v1 的「排除此人后继续」：

- 任一已配置座位在开场前没有通过准入（无工具构造通过，或受限读证据与本次绑定一致）→ 整场 `blocked`，`stop_reason` 用现有证据拒绝原因（诊断脱敏），**不发第一句发言**。少一个人的群聊是另一场会，应由用户改配置后再开，而不是悄悄少一个人。
- 开场之后的普通生成失败（超时、429、无效 JSON）按 §5.4 排除该席，法定人数还在就继续，并在公开记录里写缺席。
- 运行中证据失效、越权成功、探针无法判定：安全失败，整场作废，`stop_reason: security_failure`。这不是普通缺席，不能被「其他人还在聊」吞掉。

§13 Q6 若改成按座位排除，必须同时规定公开记录如何标明「这个标签从未进入」，并且不得在排除后把剩余单模型标成 `completed`。

## §11 配置草案

键都在 `group_chat_v3` 下。未实现前，加载器不认识这段；写下它们不会、也不应改变今天的 v1/v2 运行。表内数值是建议，不是已生效默认。

```yaml
group_chat_v3:
  turn_policy: round_robin          # round_robin | facilitator_select
  parallel_rounds: false            # true 时不得同时 facilitator_select
  anonymity: stable_label           # stable_label | off
  facilitator: null                 # turn_policy 为点名时必填参与者 id
  facilitator_timeout: blocked      # blocked | fallback_robin
  facilitator_window_ms: 120000
  publish_selection_reason: false
  use_decider: false
  allow_role_overlap: false
  max_rounds: 4
  silence_rounds: 2
  max_consecutive_same: 2
  max_consecutive_failures: 2
  confirm_revote_max: 1
  vote_window_ms: 120000
  quorum_min: 2
  allow_transcript_summary: false
  risk_accept_authority: user       # user | decider
  # budget_cap_tokens: 必填；本草案不给数字默认值
  host_sandbox:
    enabled: false                  # 锁定种类前默认关；关掉时请求得到 refused，不执行
    max_calls: 8
    timeout_ms: 30000
    max_output_bytes: 32768
    # 首片种类见 §13 Q13。未列入的 kind 一律 refused
```

可见输出帽与 §9.4 的表一并锁定，不散落在提示词的「请勿超过 800 字」里。提示词里的字数不是上界。

## §12 与 v1、v2 对照

|  | v1 辩论 | v2 六阶段共识 | v3 群聊（本草案） |
| --- | --- | --- | --- |
| 地位 | 已实现，冻结维护 | 已实现，另有已知限制 | 草案，无实现 |
| 用户怎么选 | 显式 `v1`；CLI/MCP 默认 | 显式 `v2`；Host 命令文档默认 | 将来显式 `v3`；不改上述默认 |
| 历史 | 首轮只见题目；之后只见上一轮其他人的成功回答 | 分阶段白名单；评价环节盲 | 公开事件全文按序可见，含自己的旧发言 |
| 轮内时序 | 一轮内并行，轮末对齐 | 阶段内按该阶段规则，多为并行 | 默认串行；可选并行屏障 |
| 下一位 | 固定全体 | 无自由点名 | 轮转，或主持人点名，或跳过 |
| 匿名 | 每轮每接收方重映射，弱匿名 | 逐调用重排，盲评禁自投 | 整场稳定标签；可关。不逐轮重排 |
| 收敛 | 固定轮数后总结、核验、decider | 投票、去重、精修、确认；Host 算等级 | 会中可以不确定。出口只有已确认方案包，或带 `stop_reason` 的 `blocked` / `deadlock` |
| 未完成时 | `partial` / `blocked`；`completed` 仍可能没有行动 | `blocked` / `deadlock`，行动为空 | `blocked` / `deadlock`，行动为空；未确认方案不可执行。不许只留一句「我不知道」 |
| 单方赞同 | decider 批准清单 | 任一等级都要非作者在同一版本 accept | 多数或一致，且至少一名非作者 accept。默认无 decider；打开后也要有非作者 accept，授权等级单独为 `decider_authorized` |
| 工具 | 无工具构造通过，或受限读证据；失败则排除该人 | 同一证据；失败则整场 blocked | 已锁定：审议席位无工具；代码只经 Host 的一块共享沙箱（§6）。每人一块可写盘不在范围内。证据失败则建议整场不要开始 |
| 成本形状 | 历史短，轮数固定 | 摘要把二次项的常数从全文降到摘要，二次项仍在 | 全文共享，发言输入 `O(T²)` |
| 行动字段 | `title/detail/owner/verification` | `id/text/owner/risk_refs` | 名字同 v2，版本字符串不同；交接只收已确认包 |
| 计量 | 次数账本 | 两层 token 预留；可见帽不含推理预留；推理结算可超预留 | 复用该口径；不设数字默认帽 |

## §13 开放问题（待 Ricardo 锁定）

下面每一条都是锁定前要拍板的取舍。草案在正文里先选了建议，方便对照；建议不是决定。

- **Q1 优于单模型怎么算数。** 建议：离开 draft 之前，用单独的评估（可复用 `witan tune` 的任务集，或一场 v3 对一个单模型基线）定义「更好」的判据。协议本身不偷偷再跑一个基线调用。是否做、用哪套题、做到多大规模，由 Ricardo 定。
- **Q2 匿名。** 建议：稳定标签，提供 `off`。是否要在 Host 界面显示厂商名、而模型仍只见标签？
- **Q3 主持人进不进首片。** 建议：首片只做 `round_robin`，点名规则保留在 spec 里但不实现，避免首片就引入第二个模型角色。若首片就要点名，请明确主持人默认是另一个模型还是 Host。
- **Q4 轮数、沉默轮数、输出帽、预算默认值。** 建议：`max_rounds=4`、`silence_rounds=2`、§9.4 的帽只作试点起点；`budget_cap_tokens` 无数字默认，未设置就拒绝开场。是否改成按 N 缩放，等一次真实用量再定。
- **Q5 记录超长。** 建议：失败关闭，不做摘要。若允许摘要，摘要模型是谁、摘要算不算独立支持的障碍，要另写。
- **Q6 准入失败的粒度。** 建议：任一配置座位证据不过，整场不要开始（对齐 v2）。若改成对齐 v1 的排除后继续，单模型不得 `completed`。
- **Q7 缺料旗标。** 建议：`gaps_block_conclusion` 时清空行动并 `blocked`，不沿用 v2「旗标为真仍可能保留行动」的分歧。是否要和 v2 保持同一例外？
- **Q8 运行中 Host 插话。** 建议：事件种类现在定义；首片只保证开场简报。中途插话要不要做、是否占用轮次，由 Ricardo 定。
- **Q9 断点续跑。** 建议：首片不做。将来若做，续跑前按受限读 spec 重核证据，已保存的记录不是新的证据。
- **Q10 agy 与 codex 的官方 CLI。** 建议：在受限读配方被证实前不准入。codex 订阅若走 gateway 的 chat，那是 API 形态，单独受统一 API 草案约束，不视为 CLI 已解决。agy 是继续等纯文本受限配方，还是只走网关，由 Ricardo 定。
- **Q11 decider。** 建议：默认关闭。多数不够就是这张方案失败。需要「有人拍板打破僵局」时再打开 `use_decider`，并接受 §7.2 的单次授权限制。
- **Q12 风险接受。** 建议：`user`，且运行中不等待。若改成 decider，decider 必须是非作者，并留下书面理由。
- **Q13 首片先做哪些 Host 请求种类。** 共享沙箱在不在范围内已经锁定（在范围内，§6）。这里只问首片的种类。建议：种类名单定下之前 `host_sandbox.enabled` 为 false，请求得到 `refused` 而不是改走私有盘。首片种类建议 `run_code` 与 `calc`（空沙箱、无网络、不挂用户仓库）。`read_path` 放到后面，并且只许读 Host 已经放进这块沙箱的路径，不许读用户工程里的任意路径。种类名单仍由 Ricardo 定。

§1 的产品定位与 §6.5 的否决已经锁定，不在上面的待决列表里，也不随「未点名的建议」一起改。其余未列出的协议条款，锁定时若未点名修改，视为按本文建议进入实现切片。点名修改的条款以 Ricardo 的决定为准，并回写本文件，而不是在实现 PR 里悄悄改语义。

## §14 锁定之后才适用的验收口径

现在不测、不实现。锁定并开始实现时，至少这些命题要有证据：

- 未选择 v3 的 v1/v2 路径与默认值不变。
- `|E| < 2`、预算键缺失、任一座位证据失败：零次生成调用，无行动项。
- 串行一轮中，后一位的提示包含前一位的公开正文；并行一轮中，同轮席位的前缀哈希相同。
- 厂商工具调用不被执行；方案对象上的未知键不会变成行动。`host_request` 只在 §6 的一块沙箱里由 Host 执行，结果是公开的 `host_result`；拒绝、超时、非 0 退出都不会写成 `ok`。
- 终态必有 `status` 与 `stop_reason`。没有方案包、也没有 `blocked` / `deadlock` 的「我不知道」不是合法出口。
- 只有作者 accept、或 `A = 0`、或未处理 blocker、或 `gaps_block_conclusion`：结果不是 `completed`，交接快照里没有这些行动。
- 推理 token 计入结算，可见帽不把推理算进回答长度；下一次预留越过帽时不再发请求。
- 单次 10 分钟默认（或配置的 `call_timeout_ms`）到期记失败尝试；作业级超时没有协议结果。
- codex-cli 与未配齐证据的 claude-code 不能因本协议进场。API 请求不携带 tools。
- 公开提示不含 `roster`、密钥与原始传输错误。
