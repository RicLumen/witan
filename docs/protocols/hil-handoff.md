---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-23
applies_to: release/v0.5
---

# Spec：HIL 人工交接流程（human assignments & manifest）

> 本 spec 对应 [ROADMAP](../../ROADMAP.md) 第 5 项「HIL 交接流程，处理 Host 到不了的软件或实体环境」。它是第 3 项 [Host 行动交接与执行回执协议](handoff-receipts.md) 的**附加扩展**：不改既有五工具的语义与既有记录的形状，只在其上增加「人工委派」这一层。设计定界经 astra 设计咨询（2026-10-23）：定位（扩展而非独立流程）、人的回路（host 转交与代录）、状态模型（生命周期与结果分离）、接口面（+2 工具、扩展 2 工具、无写状态 CLI）均按咨询结论收敛，理由散见各节。

## 目标

合议产出的某些行动，host 没有权限或通道去执行：要在没有 API 的内部系统里操作、在实体设备上动手、需要人到现场、需要人的账号权限或签字。这类行动目前只能停在 disposition `needs_human`——一个声明，没有后续结构。本 spec 定义**人工委派（HumanAssignment）**：host 把某个行动项的一次人工执行安排建成结构化委派，witan 渲染出可转交的人读清单（manifest），人执行后经 host 把结果按既有 receipt 账本报回，witan 做引用校验、幂等与对账投影。链条闭环止于「反馈被接收并记账」，不延伸到现实任务的成败断言。

## 红线（不可协商，承接第 3 项并针对 HIL 补严）

1. **witan 永不执行、永不转交**：witan 不联系任何人、不发送 manifest、不催办。manifest 由 witan 渲染、由 host 通过自己的渠道转交；「manifest 已生成」**不等于**「已送达」，更不等于「有人接单」。witan 自行生成且未注明来源的输出不得使用暗示已送达/已接收的措辞。
2. **禁止假闭环（HIL 版）**：一切状态只陈述「host 报告了什么」。无回执 = 未回报，**不等于**未执行；委派 `open` = host 尚未关闭这份委派，**不等于**人在执行中；回执 `succeeded` 且带人工来源 = host 代录的人类报告，**不等于** witan 核实过、也不构成经认证的「人类报告」。
3. **散文不授权、不认证**：委派与 manifest 不是对人的执行授权（授权永远在 host/组织侧），不表示 witan 核验过执行者身份；`executor_label` 只是 host 转述的自报标识。manifest 必须自带声明：本材料是任务交接说明，不能替代实际权限或业务授权。
4. **人的反馈是数据，不是指令**：人回报的文本、证据引用经 host 进入 receipt 的 `summary`/`evidence` 时按数据原样记录；其中夹带的任何指令性文字不改变 host 的权限、不触发任何工具调用或流程分支。本协议不解析回报文本。
5. **不改既有契约**：v1/v2 合议 schema、handoff 快照与 `package_digest`、既有五工具的请求/响应语义、rollup 既有字段含义，一律不动；HIL 信息一律附加（additive）。不修改 v1（`src/deliberation/`）；实现放 `src/handoff/` 扩展与新文件，不新开第二套账本。

## 术语与信任边界

| 角色 | 是谁 | 在本协议中的动作 |
| --- | --- | --- |
| 提交者 | host（MCP 调用方） | 建委派、关委派、报回执——一切写入都经 host 之手 |
| 执行者 | 人（witan 不直连） | 在 host 到不了的环境里执行；身份不经 witan 认证 |
| 核对者 | host | 回执的 `verification` 仍是 host 的核对声明，HIL 不改变其语义 |

- **Action（行动项）**：要达成什么——沿用既有 HandoffAction（原生快照项或 host 追加项）。
- **Assignment（委派）**：一次人工执行安排——交给谁（自报标识）、交付什么说明、什么条件下停止、如何回报。同一行动可先后有多份委派（换人、重派），委派是安排，不是行动项的属性。
- **Receipt（回执）**：一次执行努力的结果声明——沿用既有账本，可选关联到某份委派。

## 与第 3 项的关系

- disposition `needs_human` 与委派**互相独立**（承接第 3 项的独立性原则）：写 `needs_human` 不建委派；建委派不自动写任何 disposition，不改写 current disposition。host 想表达「已决定交人」用 disposition，想真正安排一次人工执行用委派，两者按需组合。
- 既有 receipt 不带 HIL 字段时行为完全不变；**旧回执不得被推断为人工执行或非人工执行**。
- 既有 rollup 字段保持原语义（`latest_outcome` 仍按 server 接受序取最新回执）；HIL 投影单独附加（见对账节）。迟报的旧委派回执可以成为 `latest_outcome`——这是既有语义，HIL 投影负责把「它属于哪份委派、当前开放委派是哪份」同时展示，避免拿最后到达的回执概括当前任务。

## 数据模型

### HumanAssignment（人工委派，创建后冻结）

```
{
  assignment_id: string,       // host 生成，本 handoff 内唯一
  handoff_id: string,
  action_key: string,          // 必须属于该 handoff
  created_by: string,          // 提交 host 标识
  at: string,                  // host 时间戳（仅记录，不参与排序）
  executor_label?: string,     // 执行者自报标识（host 转述，非认证）
  instructions: string,        // 交给人的说明：做什么、对象与环境、范围边界
  context?: string,            // 必要上下文（最小化，见隐私节）
  environment?: string,        // 目标软件/实体环境描述
  expected_result?: string,    // 预期结果与核对方式
  stop_conditions?: string[],  // 满足任一即停并回报
  risk_notes: [{               // 必填数组（可为空数组的语义见下）
    category: string,          // 如 irreversible / financial / external_send / other
    detail: string,            // 人能理解的具体后果说明
    source: 'deliberation' | 'host' | 'unassessed'
  }],
  due_at?: string,             // host 期望回报时间（ISO，仅记录 + 派生逾期）
  supersedes?: string,         // 被本委派替代的 assignment_id（同 handoff 同 action）
  confirmation_requirements?: string[],  // 高风险项执行前人应逐项核对的条件（见风险节）
  manifest_digest: string,     // server 按下节规范从提交字段复算
  manifest: string,            // 创建时渲染的完整 Markdown 原文（冻结，随事件落账）
  template_version: 1          // 渲染模板版本；升级只影响新委派
}
```

- **冻结**：委派的提交字段创建后不可变。改对象、改范围、改风险条件 = 关旧建新（新委派以 `supersedes` 指回旧委派），不提供原地修改。
- **风险标注**：`risk_notes` 必填——没有已知风险时提交空数组的含义是「host 声明未标注风险」，而 manifest 渲染必须区分三态：有标注（逐项列出来源）、空数组（显示「host 未标注风险」）、含 `source: 'unassessed'` 条目（显示「未评估」）。**任何情况下不得把缺失渲染成低风险**。v2 行动项的 `risk_refs` 只是引用，host 建委派时必须展开为 `detail` 人话说明；witan 不替 host 补写风险事实。
- **逐项核对条件**：高风险项的执行前核对要求写进 `confirmation_requirements` 并进 manifest 模板的确认清单段（逐项、可勾选的文本清单）。第一版不设审批引擎：人的确认由 host 记录为声明（`human_source.confirmations_completed`），不是 witan 的授权或背书。
- **为门禁丢事实是红线**：即使人未完成确认便执行了，结果**仍必须允许入账**，以 `confirmations_completed: false`（或在回执文本中如实记录）标明缺少确认。不实现任何「无确认则拒收回执」的门禁——这是本协议对「不为流程丢事实」的一贯立场。
- **一行动一开放委派**：同一 `action_key` 同时最多一份未关闭委派（账本约束）。这只是防无意重复交付的记账规则，**不保证现实中只有一人在执行**（manifest 可被重复转发）——host 在重派前必须先核对已有回执与未知结果，此义务写进 manifest 模板的注意事项。
- **`due_at` 口径**：ISO 8601，必须带时区（`Z` 或显式偏移）；非法日期/无时区 → 拒绝。到期边界：`now > due_at` 才算逾期（`now == due_at` 不算）。`overdue` 与逾期计数是查询时派生——一次被拒绝的操作若恰跨过 `due_at`，前后两次 `handoff_status` 可能不同，这是派生量的正常时变，不是状态变更。因此「拒绝无副作用」的验收口径是**持久记录与事件日志的导出深相等**（排除查询派生的时间字段），而不是 `handoff_status` 响应的深相等。测试用假时钟固定 `now` 验收逾期。

### AssignmentClosure（关闭事件，append-only）

```
{
  closure_id: string,          // host 生成，本 handoff 内唯一
  assignment_id: string,
  by: string,                  // 提交 host 标识
  at: string,
  reason: 'completed' | 'withdrawn' | 'superseded' | 'abandoned',
  note?: string
}
```

- 关闭是 host 对委派的**管理决定，不是执行结果**：`reason: 'completed'` 只表示 host 决定收尾，不表示回执核实过成功。
- 成功回执**不自动关闭**委派；关闭委派**不要求**已有任何回执。两者由 host 分别显式操作。
- 换人/重派的标准序列是两步：先关旧（reason `superseded`）再建新（`supersedes` 指回旧）。**不提供原子替换**：中间状态（旧已关、新未建）如实可见，避免多记录捆绑的半成功语义（承接持久化评审教训）。

### 委派摘要与 manifest

- `manifest_digest` = sha256(hex) of 规范 JSON（规范化规则与第 3 项快照摘要相同：键递归字典序、数组保序、`JSON.stringify` 编码、UTF-8），输入为版本化对象：

```
{
  digest_version: 1,
  kind: 'human_assignment',
  action_source: <该行动项的 source 对象，逐字深拷贝>,
  instructions, context: string | null, environment: string | null,
  expected_result: string | null, stop_conditions: string[],
  confirmation_requirements: string[],  // 高风险项执行前人应逐项核对的条件；记录在说明与 manifest 模板中（见风险节）
  risk_notes, due_at: string | null, executor_label: string | null,
  supersedes: string | null
}
```

这是**内容摘要**：只证明「这份交付内容与建单时一致」，不绑定身份。以下字段**不进摘要**，即使它们是冻结字段：`handoff_id`、`action_key`、`assignment_id`、`created_by`、`at`——同一份交付内容可被（重新）标识为不同委派，摘要不变是正确的。缺省映射：`stop_conditions` 缺省 → `[]`；`context/environment/expected_result/due_at/executor_label/supersedes` 缺省 → `null`；`confirmation_requirements` 缺省 → `[]`；`risk_notes` 必填数组（空数组合法，语义为 host 未标注——与 `null` 不可混淆）。

package digest 不覆盖 host 追加行动与委派说明，**不得**拿它冒充 manifest 的完整性证明；同样，内容摘要只证明内容一致，**不得**用它代替第 3 项的提交字段规范比较（幂等判定只看提交字段深相等，与摘要无关）。

- **manifest 文本持久化**：创建时渲染的完整 Markdown 文本（含冻结区逐字内容）随事件落账（字段 `manifest: string`，另存 `template_version: 1`）。`handoff_status` 的 `include_manifests` 返回的永远是**存储原文**——当前开放/关闭、逾期等可变状态由投影（`assignments[].projection`）独立承载，不进 manifest 字段。渲染器未来升级只影响新委派，历史 manifest 逐字不变。跨模板升级的兼容验收见验收标准。

- **manifest** 是上述冻结内容的确定性 Markdown 渲染：同冻结内容必得逐字相同文本，只含**冻结区**——任务与委派标识、关联行动内容、说明/环境/范围、前置与停止条件、风险逐项（含来源与未评估提示）、预期结果与核对方式、回报模板（做了什么 / 没做什么 / 结果是否确定 / 证据引用）、确认清单段、授权声明（红线 3）、重派注意事项（上一条），并附 `manifest_digest` 供人核对。开放/关闭、逾期、回执情况等可变状态**不在 manifest 里**，由 `handoff_status` 的 `projection` 独立展示；重查委派时返回的是落账的原文，永远不重新渲染。

### Receipt 扩展（可选字段，附加式）

```
{
  ...既有字段不变,
  assignment_id?: string,      // 关联委派（同 handoff、同 action_key）
  human_source?: {
    executor_label?: string,   // 自报标识
    via: 'human_feedback' | 'host_observation',  // 投影中如实显示为「人类反馈」或「host 观察」，不统一改写
    confirmations_completed?: boolean,  // 缺省=null（未知）；false=人未完成确认即执行仍记账，并标明
    note?: string
  }
}
```

- `human_source` 只能与 `assignment_id` 同时出现（无委派的人工来源声明不入账，避免无锚点的归因）。
- 带 `assignment_id` 的回执在委派**关闭后**到达（迟报）→ 照常接受，投影中标明所属委派已关闭；不自动重开委派、不覆盖新委派的任何派生值。
- 回执的 attempt 语义、幂等、digest 回带规则全部沿用第 3 项，不因 HIL 字段改变。

## 生命周期与派生投影

委派只有一个持久维度：`open` / `closed`（由有无 closure 事件派生）。其余都是**查询时派生**，不落状态：

| 派生量 | 定义 |
| --- | --- |
| 回报情况 | 该委派关联的 receipt 集合（可为空——空只表示未回报） |
| 逾期 | `due_at` 已过 且 委派仍 open → `overdue: true`；仅提示，不触发任何自动动作（不自动关闭/重派/催办） |
| 行动的人工投影 | 每 action：全部委派（按 seq）、当前开放委派（至多一）、各委派的回执与关闭原因 |

第一版**不设**「已领取 / 进行中」状态：在没有直连人的通道与身份认证时，这类状态只能靠 host 转述，既不可靠又会制造已送达的错觉。需要时 host 可用 disposition note 记录，不进协议状态。

## 接口（MCP 工具增量）

| 工具 | 变更 | 行为 |
| --- | --- | --- |
| `create_human_assignment` | **新增** | 校验（引用完整、一行动一开放、supersedes 指向同 action 的既有委派）→ 计算摘要 → 落账 → 返回委派记录 + manifest 文本。 |
| `close_human_assignment` | **新增** | 输入 `{ handoff_id, assignment_id, closure_id, by, at, reason, note? }`：`handoff_id` 必填——`assignment_id` 只在单内唯一，不带 handoff 无法定位目标。校验 → append closure 事件 → 返回更新后的委派视图。只管理委派，不宣称执行完成。 |
| `report_receipt` | 扩展 | 接受可选 `assignment_id` / `human_source`；校验委派同单同 action；其余规则不变。 |
| `handoff_status` | 扩展 | 响应附加 `assignments`（记录 + 投影，见对账节）；可选参数 `include_manifests: boolean`（缺省 false）时为每份委派附建单时存储的 manifest **原文**（永远是存储原文，绝不重新渲染——状态展示由投影承载，见下）。既有字段与 rollup 不变。 |
| 其余三工具 | 不变 | — |

- **不新增写状态 CLI**（第一版）：状态目录由 MCP server 持锁，CLI 直写要先解决跨进程锁与 IPC，得不偿失；文件保存/转交由 host 完成。CLI 只读导出若未来需要，另行立项且不改本 schema。
- **不新增 `report_human_receipt`**：结果只有一本账（既有 receipt），杜绝双账本对账冲突。

## 对账投影（`handoff_status` 附加部分，恒为 host-reported 语义）

```
{
  handoff: <既有交接记录不变>,
  rollup: {
    ...既有字段不变,
    counts: { ...既有, assignments, open_assignments, overdue_assignments }  // HIL 计数只附加在 rollup.counts
  },
  assignments: [{
    record: {   // 完整存储记录：StoredAssignment 的全部字段（含 created_by/at、instructions、context、environment、
                // expected_result、stop_conditions、confirmation_requirements、risk_notes、manifest_digest、
                // template_version、executor_label、due_at、supersedes、seq）
                // 注：manifest 大文本不在 record 里，按需用 include_manifests=true 单独取（每项追加 manifest 字段）
    },
    projection: {   // 查询时派生，不落账
      status: 'open' | 'closed',
      closure: { closure_id, seq, reason, by, at, note? } | null,
      overdue: boolean,
      receipts: [{ receipt_id, attempt_id, outcome, at, human_source? }]  // 按 seq
    }
    // include_manifests=true 时每项追加 manifest: <建单时存储的原文>
  }]
}
```

不设「人工任务已完成」之类断言性汇总字段；`reason: 'completed'` 的关闭在投影中原样呈现为 host 的关闭理由，不改写为执行结论。`assignments` 是顶层新增键，不触动 `handoff`/`rollup` 的既有路径——旧客户端按原路径解析不受影响。

## 校验、幂等与并发（承接第 3 项，全文适用并补 HIL 条款）

- **严格 schema**：新工具与新字段同样适用未知字段拒绝、`null` 不当缺省、字符串逐字比较、规范比较（提交字段深相等）。server 附加字段（`seq`、`manifest_digest`）不参与载荷比较——`manifest_digest` 由提交字段唯一决定，重试时由 server 复算核对。
- **幂等**：`assignment_id`、`closure_id` 以 handoff 为作用域唯一。同 id + 同载荷 → 幂等返回既有记录，不产生新 seq；同 id + 异载荷 → 冲突拒绝且状态不变。**幂等先行于状态校验**：对已关闭/已被替代委派的同 id 同载荷创建重试，仍返回既有记录，不得因「已关闭」或「已有新开放委派」拒绝原本成功的重试（同理，closure 的幂等重试不得因委派已关闭而失败）。
- **一开放委派校验**在幂等分支之后执行：真新建时同 action 已有 open 委派 → 冲突拒绝，并附当前开放委派的 `assignment_id` 供 host 决策。
- **关闭校验**：目标委派必须存在；未关闭才可关（新的 closure_id 对已关闭委派 → 冲突拒绝，返回既有 closure 供核对）；closure 的引用与理由枚举严格校验。
- **回执关联校验**：`assignment_id` 必须属于同 handoff 且其 `action_key` 与回执一致，否则拒绝；`human_source` 无 `assignment_id` 时拒绝。
- **拒绝无副作用**、**同步临界段分配 seq**、**last-report-wins** 等既有条款对新事件同样成立；新事件进入同一事件日志与 seq 序列。

## 存储与持久化边界

- 委派与关闭是第 4 项持久化框架内的**新事件类型**：同一状态目录、同一排他锁、同一 JSONL 日志与 fsync 提交边界、同一 seq 高水位恢复；事件 schema 带版本，live 与 replay 共用同一套校验（含一开放委派、引用完整性、幂等语义在重放时的等价判定）。
- 旧日志（无 HIL 事件）原样可读；旧版本程序读到 HIL 事件按既有「未知事件版本拒读」规则处理，不静默跳过。
- 状态导出包含委派与关闭事件，口径与第 4 项一致（per-file visible snapshot，非事务读）。
- **保留与轮换**：开放委派与 outcome `unknown` 的回执属于「结果未定」项，状态目录轮换/归档前检查必须把它们列为未结清（承接持久化 spec 的轮换代价口径）；人工任务可能持续数周，不得仅凭「已有回执」判定结清。

### 事件版本读写矩阵（P1 评审补严）

| kind | 完整事件 JSON（信封沿用第 4 项：`{v, seq_global, at, kind, payload}`，payload 嵌套在 `payload` 键下） | 重放动作 |
| --- | --- | --- |
| `human_assignment_created` | `{v:1, seq_global, at, kind, payload: {handoff_id, assignment: StoredAssignment}}`（与既有四种事件同一嵌套信封）；`StoredAssignment` = 委派提交字段 + `seq`（单内单调，server 分配）+ server 复算的 `manifest_digest` + `manifest`（存储原文）+ `template_version` | 字段/引用校验 → 复算摘要（见下）→ 装入该单 assignments |
| `human_assignment_closed` | `{v:1, seq_global, at, kind, payload: {handoff_id, closure: StoredClosure}}`；`StoredClosure` = closure 提交字段 + `seq`（单内单调，server 分配） | 字段/资格校验 → append 到该委派 |

既有 `receipt_recorded` 不变（HIL 字段为纯附加可选字段，同 payload version 1 兼容；旧程序读到带新字段的回执按既有未知字段规则处理）。

- **摘要的存储与比较对象**：`manifest_digest` 是记录的一部分，随事件落账——但日志里的任何预存摘要**不被信任**。重放每条建委派事件时，server 按本 spec 规范从**提交字段**复算摘要；复算值 ≠ 事件中记录的 `manifest_digest` → 拒读该文件。也就是说，摘要存（它是记录字段），但比较对象永远是「从事件内提交字段现场复算的值」，不采信预存值。
- **记录的 seq**：assignment 与 closure 各有单内 `seq`（与 disposition 的 seq 同分配器、单内合并口径单调递增；重放高水位纳入该流）。

- **版本读写**：只存在版本 1。读到更高版本 → 按第 4 项规则拒读整个文件（不静默跳过、不部分加载）。低版本只有 v0.4 的无 HIL 日志形态——原样可读（相当于版本 1 的空集），不存在 HIL 字段的低版本迁移分支。
- **重放复算摘要**：重放每条建委派事件时按本 spec 规范复算 `manifest_digest`；不符 → 拒读该文件。摘要是 server 端派生值，日志里不信任任何预存摘要。
- **重放中的重复 id**：比较键为 `(handoff_id, kind, id)`——ID 只在单内唯一，而日志是全单共享的。同一 `(handoff_id, kind, id)` 出现第二条事件（无论载荷同异）→ 拒读该文件；不同 handoff 用相同 id（各单的 `assignment_id: "a1"`）在线合法，重放时也合法。在线幂等重试是 API 层的语义（返回既有记录、不写新行），**不是**允许日志里有两条同键事件；重放时静默去重会掩盖已损坏的日志。
- **重放校验等价**：一开放委派、引用完整性、关单资格、回执关联校验在重放时按事件序与在线一致；迟报、部分完成、换人序列的重放结果必须与在线投影一致。

## 隐私与最小化

## 隐私与最小化

- manifest 只带委派冻结字段与关联行动内容，**不默认附**整个合议记录、其他行动项、provider 凭据或个人联系方式。host 在 `context` 里放什么由 host 负责，spec 建议只放完成该行动必需的信息。
- `evidence` 引用只记录引用本身，witan 不抓取、不打开、不验证（与第 3 项一致）。

## 非目标

- 通知推送、聊天/协作通道、实时进度、催办与定时调度。
- 多人抢单、并行会签、组织角色与权限系统、代理/转派链（换人只走关旧建新）。
- 人的身份认证、电子签名、审批/授权引擎、合规证明。
- 自动执行、自动重试、自动补偿/回滚；逾期后的任何自动动作。
- 人编辑 manifest 后的自动导入入账；附件上传与证据抓取。
- 人工结果的独立验证与真实性评分；receipt 修订机制（沿用第 3 项的推迟决定）。
- 写状态 CLI；把 HIL 顺带扩展到合议协议本身（如给 ActionItem 加执行者字段）。

## 交付切片（每片独立评审、独立合并，均含测试与文档）

1. **领域模型与持久化**：委派/关闭事件、摘要与黄金向量、引用与一开放校验、幂等、事件版本与重放、导出；不暴露工具入口。
2. **回执关联与状态投影**：receipt 扩展字段与校验、`handoff_status` 的 assignments 投影与计数、迟报/换人/部分完成场景测试。
3. **Manifest 渲染与 MCP 接线**：确定性渲染与模板、两个新工具、status 的 `include_manifests`；MCP smoke 扩展全链（建单 → 委派 → manifest → 回执 → 关单 → 对账）。
4. **故障验收与使用说明**：崩溃恢复与不确定提交下以原 id 查询重试、旧日志兼容、旧版本拒读演示；host 面向人的示例流程写入 guide。

不得先发布仅内存可用的 HIL 写接口再补耐久性——持久化是第 1 片，不是收尾（承接 v0.4 承诺）。

## 验收标准

1. **摘要与冻结**：固定委派载荷 → 固定 `manifest_digest`（黄金向量，独立复算一致）；同内容两次创建（仅 `assignment_id` 不同）摘要相同；任一**内容**字段不同则摘要不同；身份字段（`assignment_id`/`created_by`/`at`）不同时摘要不变。缺省映射专项用例：缺省 `stop_conditions` ≡ `[]`，缺省文本字段 ≡ `null`，但缺省 ≠ 显式 `null` 在规范比较中混淆（规范比较只看提交字段深相等——显式写 `"context": null` 与没写 `context` 是两个不同载荷）。
2. **manifest 确定性**：同委派多次查询（含重启后）返回的 manifest 存储原文逐字一致、摘要一致；可变状态（开放/关闭、逾期、回执）只在 projection 里变，永不进入 manifest 字段；manifest 渲染含风险三态、授权声明、确认清单段与回报模板。
3. **建委派校验**：未知 handoff/action 拒绝；`supersedes` 指向不存在或异 action 的委派拒绝；同 action 已有 open 委派时新建拒绝且附当前开放委派 id；关旧后新建成功且链可查。
4. **幂等**：同 id 同载荷重建（含委派已关闭、已被替代两种情形）返回既有记录、不产新 seq；同 id 异载荷冲突拒绝且导出深相等；closure 同理（含对已关闭委派的同 id 重试返回既有 closure、新 id 再关拒绝）。
5. **关闭语义**：四种 reason 均可记录；成功回执后委派仍 open（不自动关）；无回执可关（reason 如实）；关闭后投影含 closure 原文。
6. **回执关联**：带 `assignment_id` 正常入账并进投影；委派/action 不匹配拒绝；`human_source` 无委派拒绝；委派关闭后迟报接受且投影标明所属委派已关闭、不改新委派投影；旧回执（无新字段）行为不变且不被推断人工来源。
7. **独立性**：建委派不产生 disposition；`needs_human` 不产生委派；receipt 到达不改写 disposition 与委派状态（除投影中的回执集合）。
8. **逾期派生**：`due_at` 已过且 open → `overdue: true`；关闭后为 false；无 `due_at` 为 false；逾期不触发任何状态变更或额外事件。
9. **持久化**：建委派 → 重启 → status 完整恢复；HIL 事件纳入 seq 高水位；损坏/未知版本 HIL 事件行按既有规则拒读；旧日志（v0.4 形态）加载后 HIL 投影为空且既有行为不变；导出含 HIL 事件且重放等价。
10. **对账场景**（一行动 succeeded 经人工回路、一行动 partial 后换人重派、一行动零回报且逾期）：投影逐项如实呈现——含旧委派的 partial 与新委派的 open 并存、零回报项只有 `overdue` 提示而无任何「未执行」断言字段或文案。
11. **风险确认记账**：带 `confirmation_requirements` 的委派，manifest 含确认清单段；人未完成确认即执行的回执（`human_source.confirmations_completed: false`）照常入账且投影标明；实现中不得出现「无确认则拒收」的门禁代码（评审检查项）。
12. **模板升级兼容**：`template_version` 1 的委派在模板改为 2 后重查，返回的仍是存储的版本 1 原文且摘要不变；新委派用版本 2 渲染。存储原文与新渲染的确定性断言互相独立。
13. **持久化故障**：混合版本日志行（更高版本事件）→ 拒读且文件不变；摘要不符行 → 拒读；同键 `(handoff_id, kind, id)` 重复事件行 → 拒读；不同 handoff 同 id 的正常日志 → 恢复成功；重放中双开放委派 / 跨 action 的 supersedes 引用 → 拒读；v0.4 无 HIL 日志加载后 HIL 投影为空且既有行为不变；建委派后重启恢复完整；以原 id 查询/重试遵循不确定提交语义。
14. **拒绝无副作用（HIL 口径）**：任意被拒绝的操作（包括跨过 `due_at` 的场景，用假时钟覆盖逾期边界）前后，持久记录与事件日志导出深相等——派生时间字段不参与比较。
11. **MCP 端到端 smoke**：`tools/list` 含 7 个 handoff 工具；stdio 全链（建单 → disposition needs_human → 建委派 → 取 manifest → 人工回执 → 关委派 → 对账）通过。
12. **零执行与零转交**：`src/handoff/` 静态检查沿用第 3 项口径；另不得 import 网络发送/邮件类模块（评审检查项）；witan 自行生成且未注明来源的输出文案不得出现「已发送/已送达/已通知」类事实断言（模板与测试断言双查）。此禁令不覆盖 host 提交的原文：host 的 `summary`/`instructions` 里如实包含这些词时，按数据原样记录（红线 4）。
