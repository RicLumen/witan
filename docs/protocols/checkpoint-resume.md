---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-25
applies_to: main
---

# Spec：审议中途断点续跑（checkpoint & resume）

> 对应 [ROADMAP](../../ROADMAP.md) 第 4 项「审议进行中的阶段状态机断点续跑」。
> 前置状态（v0.4 已交付，见 [persistence](../architecture/persistence.md)）：终态 job、handoff 事件、quota 账本落盘且重启可恢复；**运行中 job 不落盘**——server 重启后 running job 诚实地「不存在」，host 只能重新发起。这是刻意取舍，不是 bug。本项在不推翻该取舍的前提下补一层：**阶段边界断点**——跑到一半的审议可以从最后一个已完成阶段继续，而不是从头再来。
>
> v0.4 spec 明确把本项列为非目标，理由是「阶段内是进行中的模型调用，部分输出的语义属于协议运行时而非事实记录，续跑会改变协议语义（票面、账本都要能从一致点重放，是 R-19 级别的独立工程）」。本 spec 正面回答这个理由：断点只落在阶段边界，阶段内输出永不作为断点；票面与账本只追加、不改写（见「恢复语义」）。

## 设计修订（2026-10-24，astra 设计评审后）

首轮设计评审结论为「设计需调整」（4 P1 + 2 P2），以下修订逐条闭合，增量复核通过前不动手实现：

1. **P1 断点补输入**：断点顶层新增 `topic`（最终拼装题）、`max_rounds`（有效轮数）、`roles`（角色标识）；`frozen_roster` 明确含重建 provider 所需的连接记录；`prevTexts`/transcript 从 rounds 推导，不重复保存。
2. **P1 pending 模型**：引擎在调用落定当时记录 pending（轮次按参与者、单调用阶段记 output）；被暂停取消的调用不记入 pending，续跑时重发；decide 已返回未终态的窗口走 `pending.result`。
3. **P1 quota 对齐**：区分「恢复已保存输出（不调 scheduler、不扣账）」与「重发丢失输出（新尝试、正常扣账）」；`calls_made` 为报告口径（断点值作种子 + 续跑新尝试），200 次预算跨恢复延续；崩溃时在途调用的账本级重复扣账如实声明为例外。
4. **P1 终态提交协议**：终态落盘确认成功后才删断点；启动时先对账（终态集合中的 job 的残留断点删除）再开放 resume；驱逐同时删断点；续跑的终态判定按 status（四种终态全覆盖），不只看 result 是否存在。
5. **P2 匿名视图冻结**：轮次开始时一次算好每位接收者的匿名视图、存入 pending，重发原样复用；R02 只保证独立性，不保证重发请求相同。
6. **P2 checkpointed 契约**：`checkpointed` 是派生响应类型，永不赋给 `Job.status`；查询优先级：已存在 job（含全部终态，`timeout` 也是终态）优先，仅无 job 且断点有效时返回 checkpointed；resume 拒绝已有运行任务或已终态的 job。

## 设计修订第二轮（2026-10-24，增量复核后）

增量复核结论仍为「修订仍需调整」，以下四项按复核处方落定：

1. **P1 冻结请求配置**：`frozen_roster` 除连接记录外，必须一并冻结 `system_prompt`、`quota`/`quota_group`、有效 model 与 reasoning effort（执行会读这些字段，只冻连接字段会改变重发输入或扣账账户）。
2. **P1 凭据不进断点**：凭据材料永不冻结落盘；续跑时对冻结的参与者 id 从当前 config.yaml/来源重新解析凭据，缺参与者或解析失败 ⇒ 续跑明确失败。availability 探测仍跳过（成员资格由冻结 roster 定），只新鲜解析凭据材料。
3. **P1 驱逐耐久顺序**：断点删除耐久成功之前，不得从耐久终态集合移除该 job；启动对账必须用完整加载集合、在任何裁剪前完成；清理节「驱逐不影响断点」为旧文，已修正。
4. **P2 单调用 pending 判别联合**：`output?: string` 改为成功/失败判别联合，缺失才表示重发；pending 消费时其确定性后果（parseErrors、stages）只合并一次。
5. **P2 预算种子接口与口径**：明确 `SchedulerOptions.initialCallsMade`（非负整数校验、预算边界、reservations 清零、复用共享 ledger、种子不触发 charge）；「200 次跨恢复」限制的是种子报告口径，崩溃前未进断点的尝试不在种子内，实际总尝试可能超 200（真总尝试上限需逐 job 耐久计数，另立项）。
6. **范围澄清**：匿名视图冻结保证仅适用于优雅暂停路径；崩溃路径无 pending，不承诺视图与崩溃前相同。resume 并发拒绝须在首个异步操作前占用该 job。`timeout` 是终态，不是仍在执行的任务。

## 设计修订第三轮（2026-10-24，三审后，未单开四审）

三审结论仍为「修订仍需调整」，但只剩凭据校验边界一个实质缺口与两处文字冲突，处方现成，直接落入 spec，改动随切片 1 PR 接受 astra 全量评审（既定门禁）：

1. **P1 凭据校验边界**：loader 会把未设置的环境变量展开为 `''`，openai-compatible 构造器接受空 key 直到调用时才失败——跳过 availability 后可能先恢复任务、扣账，再沦为普通阶段失败。故 resume 调度前必须按冻结 transport 检查所需凭据，缺失或空值 ⇒ 拒绝整个 resume；CLI transport 由 CLI 当前认证来源处理，不要求 api_key。实现必须显式投影可持久化字段，绝不序列化 loader 返回的完整配置或 provider 实例；连接字段含 URL 内嵌认证时不得原样冻结。
2. **P2 文字冲突**：恢复语义第 5 条与验收第 4 条的「不用/不读当前配置」改为「请求配置与成员资格用冻结值，仅凭据读取当前来源」；保留旧 id 时可恢复，删除旧 id 时明确失败。
3. **预算种子边界**：种子等于上限时仍可恢复已有输出，仅新尝试被预算拒绝。

## 目标

1. server 重启（正常关闭或崩溃）后，**进行中审议不从头再来**：从最后一个已完成阶段边界续跑，已完成阶段的模型输出一字不重跑、不重收费。
2. 续跑结果与不中断运行的结果在**已完成部分逐字一致**：已完成阶段的输出、票面、审计前缀在续跑后保持不变；未完成部分重新执行，其模型输出天然可能不同（模型非确定性），不承诺终态全文一致。
3. 不破坏既有纪律：charge-before-dispatch 的 quota 记账、审计账本只追加、终态 job 仍走现有终态落盘与驱逐、handoff 幂等语义。

## 范围

- v1 引擎（`src/deliberation/protocol.ts`）与 v2 引擎（`src/consensus/protocol.ts`）的阶段边界断点。
- JobManager（`src/mcp/jobs.ts`）的断点状态与续跑入口；MCP `resume_deliberation` 工具与 `deliberation_status` 的断点摘要。
- 新断点存储 `checkpoints.json`（与 `jobs.json` 同目录、同耐久协议）。

## 非目标

- **阶段内断点**：模型调用进行中不落点。崩溃时该阶段内已完成的调用按「边界外」处理（见「写入时机」的取舍说明）。
- **多断点历史 / time-travel**：每 job 只保留最新一个断点；不提供回退到更早阶段、复刻分支的功能（LangGraph 的 time-travel 在此不取）。
- **修改已完成阶段的输出**：不提供「暂停后人工改中间结果再续跑」（LangGraph 的 edit-state 模式）；断点是只读恢复点，不是编辑入口。以后如需，走独立立项。
- **跨机器迁移**：断点含本地 provider 配置快照，不保证换机器可续跑；单机本地工具口径。
- **CLI 一次性 `witan deliberate` 的断点**：进程即用即走，仍不落盘（与 v0.4 非目标一致）。断点只服务 MCP server 的长驻 job。
- **修复 R-19**：v2 审计账本的已知限制（事件可变、重放材料不完整）原样继承；本项不宣称断点续跑使账本变得完整可重放或不可篡改。

## 复用调研（动手前先搜现有实现，本 spec 的复用结论）

本节是用户 2026-10-24 立下的复用优先原则在本项的落地：先找、再定、后写。

### LangGraph checkpointer（直接参考，核心模型采纳）

LangGraph 的持久化是「写前日志式 agent 状态机」：每 superstep 结束后把完整通道状态序列化落盘；checkpoint = 版本化快照（`channel_values` + `channel_versions` + 未应用的 pending writes）；`thread_id` 命名一个 run；resume 从最新 superstep 边界继续，**失败 superstep 内已成功节点的写不重跑**（pending writes 保留）；`interrupt()` 的节点在 resume 时从头重跑，因此中断点之前的副作用必须幂等。

映射到 witan（逐条对应，不照搬 API）：

| LangGraph 概念 | witan 对应物 |
| --- | --- |
| superstep 边界 | 阶段边界：v1 的 preflight 后、每轮后、summarize 后、verify 后；v2 的六阶段每阶段后（引擎现有 `throwIfAborted` 检查点即天然边界） |
| checkpoint（channel_values） | 断点快照：已完成阶段的全部输出（v1 的 `rounds[]`、`summaryMarkdown`、`verification`；v2 的各阶段产物与 `phases[]`）+ `stages[]`、`parseErrors[]`、`degraded[]`、effort 诊断快照 |
| pending writes | 优雅暂停时：阶段内已完成调用的输出可随暂停刷入断点；崩溃时：阶段内进度丢失（见「写入时机」取舍） |
| thread_id | job id（已存在、稳定、唯一） |
| interrupt 节点重跑 + 副作用幂等 | 续跑重进下一阶段；已完成阶段绝不重跑，故不存在重复副作用；阶段内重发的调用天然幂等（见「为什么阶段内重发是安全的」） |

**不采纳的部分**：time-travel（多 checkpoint 历史）、edit-state、Postgres/SQLite 后端。witan 的存储纪律是文件 + 原子替换（v0.4 定案），断点存储沿用它，不引入数据库。

### Temporal 式耐久执行（参考但否决）

Temporal 用事件溯源 + 工作流历史重放实现任意点恢复，能力最强，但要求把引擎重写为确定性工作流（全部副作用经历史回放），与 witan 现有的「每轮请求按 allowlist 现场构造、无会话历史」（R02）的线性引擎形态不匹配。否决：只取其结论——**恢复点必须是确定性边界**，而不是本项的架构。

### 为什么阶段内重发是安全的（witan 自有性质）

v1 的隔离契约（R02）是关键：每轮请求只由 topic + 上一轮发言现场构造（含自己的上一轮回答，标明 `own`；不含更早轮次），不依赖本轮内兄弟调用的结果。因此同一轮内缺失的调用可以独立重发，重发结果与「未中断时」在协议语义上等价——重发不改变任何已完成调用的输入。旧断点里没有 `own` 的视图按当时冻住的内容重发。v2 各阶段的调用同样只依赖已完成阶段的冻结产物（Phase 2 的 ballots 只依赖 Phase 1 的 proposals，依此类推），阶段内重发不污染已完成输入。这是本 spec 敢在「阶段内已完成调用保留、未完成调用重发」上立足的依据；没有 R02，这条不成立。

## 设计

### 断点内容（Checkpoint，版本化 JSON）

```ts
interface Checkpoint {
  schema_version: 1;
  job_id: string;
  protocol: 'v1' | 'v2';
  /** 已完成阶段边界的序号：v1 为 'preflight' | 'round:N' | 'summarize' | 'verify'；v2 为阶段名。 */
  phase: string;
  /** 断点时刻的引擎累积状态（协议相关，见下）。 */
  state: unknown;
  /** 正在进行的阶段的 pending（见「pending 模型」）；仅优雅暂停时有，崩溃断点无此字段。 */
  pending?: PendingStage;
  /** 已完成阶段的审计前缀摘要（v2 必填；v1 为空）：事件数 + 末事件摘要。 */
  audit_digest?: { count: number; tail: string };
  /** 断点时刻的 quota 报告口径：scheduler 累计尝试数（续跑时作种子继续累加，不重置）。 */
  calls_made: number;
  /** 最终拼装题（question/context/constraints/candidates 拼装结果）：运行中 job 不落盘，重启后仅凭 job_id 无法反推，故必须存入断点。preflight 断点尤其依赖它。 */
  topic: string;
  /** 有效轮数（由 effort 决定）：同上，重启后无法反推，必须存入断点。 */
  max_rounds: number;
  /** 角色标识（deliberators/decider/summarizer/verifier 的原始 id）：冻结 roster 的一部分。 */
  roles: { deliberators: string[]; decider: string; summarizer: string; verifier: string };
  /** 冻结的解析后 roster：可用参与者、degraded、fallback 标记、重建 provider 所需的参与者连接记录（transport/连接字段），以及每位参与者的冻结请求配置：有效 model、reasoning effort、`system_prompt`、`quota`/`quota_group`（执行会读这些字段，只冻连接字段会改变重发输入或扣账账户）。凭据材料永不冻结落盘：续跑时对冻结的参与者 id 从当前 config.yaml/来源重新解析凭据，缺参与者或解析失败 ⇒ 续跑明确失败。availability 探测仍跳过（成员资格由冻结 roster 定），只新鲜解析凭据材料。续跑时按冻结记录重建 provider（factory 的 createProvider 直接构造，探测在独立的 resolveParticipants 中）；重建失败 ⇒ 续跑失败，不静默换 roster。
 * resume 调度前的凭据校验边界：按冻结 transport 检查所需凭据（api_key 类 transport 要求非空；CLI 类 transport 由 CLI 当前认证来源处理，不要求 api_key），缺失或空值 ⇒ 拒绝整个 resume——绝不能先恢复任务、扣账，再沦为普通阶段失败。实现必须显式投影可持久化字段（上面列出的字段），绝不序列化 loader 返回的完整配置或 provider 实例（loader 已展开秘密）；连接字段含 URL 内嵌认证时不得原样冻结。 */
  frozen_roster: unknown;
  /** effort 诊断快照（与 runtime_metadata 同源，续跑后沿用）。 */
  runtime_metadata?: EffortDiagnostic[];
  updated_at: string; // ISO，断点写入时刻
}

/** 正在进行的阶段的 pending：优雅暂停时刷入断点，崩溃时不存在（仅内存）。 */
interface PendingStage {
  /** 正在进行的阶段：v1 为 'round:N' | 'summarize' | 'verify' | 'decide'；v2 为阶段名。 */
  phase: string;
  /** 轮次内已结算的调用输出（成功与真实失败）；被暂停取消的调用不在其中，续跑时重发。 */
  responses?: Record<string, { ok: boolean; text?: string; error?: string }>;
  /** 本轮每位接收者的匿名视图（轮次开始时一次算好），重发时原样复用，保证输入与中断前一致。 */
  views?: Record<string, { name: string; text: string; own?: boolean }[]>;
  /** 单调用阶段（summarize/verify/decide）已结算的结果（成功或真实失败的判别联合）；缺失表示未执行，续跑时重发。成功返回的 decide 窗口即由此覆盖。 */
  result?: { ok: true; output: string } | { ok: false; error: string };
}
```

- v1 的 `state` = `{ rounds, summaryMarkdown, summaryStatus, verification, stages, parseErrors, degraded, startedAt, participantLabels }`（`decision` 只在 decide 后存在，故不在已完成 state 中；decide 已返回未终态的输出走 `pending.result`）。`participantLabels` 是整场固定的 id → 匿名标签，续跑原样复用；旧断点可以没有该字段。`prevTexts` 与 transcript 从 rounds 推导（最后已完成轮次的成功文本即 prevTexts），不重复保存。topic/max_rounds/roles 不在 state 里，在断点顶层。
- v2 的 `state` = 各阶段已完成产物的集合 + `phases[]`、`parseErrors`、冻结名单 E、proposal/direction 映射、`calls`/`tokens`/`usage` 累计量。**审计事件本身不进断点**：审计账本随终态结果落盘（v0.4 既定），断点只存其前缀摘要；续跑时新事件追加在前缀之后（见「审计」）。
- `frozen_roster` 冻结的是**解析后**的 roster（可用参与者、degraded、fallback 标记），不是原始 YAML：续跑时 provider 按冻结配置重建，不重跑 availability 探测。理由：重探测可能因网络/配额变化改变 roster，使已完成阶段的「参与者集合」假设失效。

### 写入时机与存储

- **写入点**：每个阶段边界完成时（引擎现有边界检查点之后），同步写断点，再进入下一阶段。写失败按 v0.4 停写态处理（变更拒绝、标注 `persistence: "failed"`），不静默跳过。
- **存储**：`checkpoints.json`，`{schema_version, checkpoints: [...]}`，与 `jobs.json` 相同的原子替换协议（同目录临时文件 → fsync 文件 → rename → fsync 目录）。每 job 只留最新一条；job 终态结算时删除其断点（终态结果已落盘，断点使命结束）——删除必须遵守「终态提交协议」（见恢复语义第 7 条）。
- **pending 捕获（P1-2 的模型）**：现有引擎的轮次内结果只作为 `Promise.all` 子任务返回值存在，整轮结束并通过 abort 检查后才 `rounds.push`——不改造就 capture 不到阶段内进度。因此引擎必须改造：每调用落定当时（成功或真实失败）即记入内存 pending 累加器；轮次开始时一次算好每位接收者的匿名视图、存入 pending（见 P2-5；该保证仅适用于优雅暂停路径，崩溃路径无 pending，不承诺视图与崩溃前相同）。单调用阶段（summarize/verify/decide）结算当时即记 `pending.result`（成功或失败的判别联合）。被暂停取消的调用不记入 pending（取消 ≠ 失败，续跑时重发，绝不把取消误判为已完成失败）。pending 消费时其确定性后果（parseErrors 条目、stages 条目）只合并一次：暂停进程的内存态已丢弃，重放是唯一应用者。
- **取舍（写放大 vs 阶段内进度）**：崩溃时阶段内已完成调用的输出**不**在断点里——pending 只活在内存，崩溃即丢；每调用一写会把断点写放大 N 倍（每轮 N 个 deliberator），而收益只是省一次重发。v1 的首版接受这个取舍：崩溃续跑重进**当前阶段**（不是下一阶段），该阶段调用按「阶段内重发」规则处理（见下）。优雅暂停（shutdown）时则不同：暂停流程有时间把内存 pending 刷入断点——暂停的断点 phase 仍为「上一已完成边界」，但含 `pending`，续跑时只补未完成调用。

### 恢复语义（核心承诺，逐条）

1. **已完成阶段绝不重跑**：断点 state 原样装回引擎，下一阶段从断点 phase 的下一个边界开始。已完成阶段的模型输出、票面、stages、parseErrors 逐字保留。
2. **阶段内重发规则**：续跑进入一个阶段时，该阶段内断点 pending 中已有的调用输出保留（轮次 responses 的成功与真实失败、单调用 result 的成功与失败都算已结算），只对缺失的调用发新请求（v1 轮次：pending 中没有的 deliberator；v2 阶段：缺失的 ballot/proposal）。重发调用的输入复用 pending.views（轮次开始时一次算好的匿名视图），不重新随机打乱——R02 只保证同轮调用相互独立，不保证重发请求相同，视图冻结才是输入一致的依据。无 pending 的崩溃续跑：当前阶段全部调用重发（阶段内输出已丢，无可保留）。

   **v2 pending 消费（切片 3）**：v2 引擎的 `call` 包装按阶段前缀的 `what` 键恢复已结算调用（成功文本与失败 null 都算已结算，不重发、不扣账、不记新审计事件），缺失的才发新请求；恢复门控只看当前执行阶段（`pendingPhase`，与 holder 有无无关——无 holder 的直接调用方也能恢复，只是不能暂停）。phase 2 的匿名标签映射与轮次视图同理冻结：阶段开始时一次算好每位投票者的 label→proposal 映射、存入 pending 的 `labelMaps`，续跑复用（重洗会把已恢复选票的 ranked 标签指到错的提案上）；映射缺失或阶段不匹配的陈旧 pending（如 phase6 组装尾巴期间暂停）按形状校验通过、消费时安全忽略，不拒绝整个断点。被 caller abort 取消的调用永不记入 pending（取消 ≠ 失败），且 abort 会抛错中断 run——见「关闭路径的行为变更」。
3. **quota 不重收（区分恢复与重发）**：已完成调用在 v0.4 纪律下早已记账（quota.json durable）。恢复已保存输出时**不调 scheduler、不产生新调用、不扣账**；重发丢失输出是新尝试，**正常走 scheduler 扣账**。`callsMade` 是报告口径：续跑时新 scheduler 以 `SchedulerOptions.initialCallsMade`（断点 `calls_made`，校验非负整数及预算边界）初始化 `totalCalls`、`reservations` 清零、复用共享 ledger，种子本身不触发 charge（200 次预算跨恢复延续）；种子等于上限时仍可恢复已有输出，仅新尝试被预算拒绝。**口径声明**：「200 次跨恢复」限制的是种子报告口径；崩溃前未进断点的尝试不在种子内，实际总尝试可能超 200——真总尝试上限需逐 job 耐久尝试计数，另立项。**如实声明的例外**：崩溃时在途调用（已扣账、输出已丢）重发时会在账本级再扣一次——quota 账本按账户/日期聚合、无调用标识，无法事后对冲；「不重收」承诺覆盖恢复的输出，不覆盖在途调用的账本级重复扣账。
4. **审计只追加**：续跑产生的新审计事件序号接在断点前缀之后；前缀事件（v2）不重写、不重排、不删除。断点恢复时先校验前缀摘要，不匹配 ⇒ 拒绝续跑并报错（不以损坏断点续跑）。
5. **配置冻结**：续跑用断点的 `frozen_roster`：请求配置与成员资格用冻结值，**仅凭据读取当前来源**。用户改了配置后，旧断点仍按冻结 roster 续跑；如需新配置，正确动作是新开审议，不是续跑。
6. **终态优先**：job 已有终态时断点视为过期。判定按 **status**（completed/partial/blocked/failed/timeout），不只看 result 是否存在——failed 与 timeout 没有协议结果，同样否决续跑。`timeout` 是 `max_duration_ms` 中止，结算时删除断点。
7. **终态提交协议（P1-4）**：终态结算顺序为：终态集合落盘 → **确认成功** → 删断点。`persistFinished()` 现状吞掉保存异常、调用方无法确认成功——结算路径必须改用可确认的保存（失败则不断点、不推进）。**驱逐耐久顺序**：断点删除耐久成功之前，不得从耐久终态集合移除该 job——驱逐路径须先删断点并确认，再保存裁剪后的集合；否则「先持久化移除终态、再删断点」两步间崩溃，重启后已无终态证明可供对账（停写态覆盖不了进程直接崩溃）。**启动对账**：用完整加载集合对账（删终态 job 的残留断点），在任何裁剪（`slice(-MAX_FINISHED_JOBS)`）前完成；内存裁剪本身不写盘，后续保存只移除断点已删的 job。断点删除失败时走 v0.4 停写态（health.failed halt 后续变更），断点保留但终态优先仍由启动对账与 status 判定兜底——残留断点永远不能使已终态 job 复活。断点写盘（sink 保存、驱逐删除、结算删除）同样受 JobManager 停写态约束：shutdown 超时后不再写盘，跳过写盘留下的旧边界仍是合法恢复点。

### Job 状态与接口

- Job 增加可选字段 `checkpoint?: { phase: string; updated_at: string }`（摘要，不含 state 全量——state 全量只活在 `checkpoints.json`）。
- **不新增 `paused` 状态值**：`checkpointed` 是**派生响应类型**，永不赋给 `Job.status`（`JobStatus` 与文件存储的终态契约都不含它；`jobToResult()` 透传 status 的现状不受影响）。查询优先级：已存在 job（含全部终态；`timeout` 是 `max_duration_ms` 中止后的终态，不是仍在执行）优先返回其真实状态；**仅**内存中无 job 且磁盘断点有效时，`deliberation_status` 返回 `status: "checkpointed"` 派生视图（不写回 jobs.json）与断点摘要。
- 新 MCP 工具 `resume_deliberation`：参数 `{ job_id }`；校验：断点存在、摘要匹配、协议版本支持、**该 job 无运行中任务**（同一断点并发执行必须拒绝；拒绝须在首个异步操作前占用该 job）；成功后该 job 回到 running，后续 `deliberation_status` 照常轮询。断点不存在 / 已终态（含 `timeout`）/ 摘要不匹配 / 已有运行任务 ⇒ 明确报错（不静默新开审议——新开与续跑是两种动作，绝不混淆）。
- CLI：首版不加 `witan resume`（MCP 先行；CLI 续跑为后续切片，由用户定优先级）。

### 关闭路径的行为变更（已采纳，切片 3 落地）

`JobManager.shutdown()` 不再让进行中 job 失败：**shutdown 时正在跑的 job 先暂停**——把最新断点（含内存 pending）刷盘，job 以 checkpointed 派生视图存在（`Job.status` 不新增 `paused` 值），server 退出；重启后 host 可 `resume_deliberation` 续跑。这是行为变更：原来「关闭 = 进行中 job 失败」变成「关闭 = 进行中 job 可续跑」。

实现要点（切片 3）：暂停刷盘在首个 await 前同步完成（closing → pausing → 逐 job 刷盘 → abort 控制器）；job 故意留在内存 map 里不删除——恰好此时自然跑完的任务仍能在原对象上终态结算（删 map 会丢结果并让结算删掉刚刷的断点）；run 的 catch 在 pausing + signal aborted 时记 `paused for resume` 而非失败；停写态（shutdown 超时）下刷盘与结算写盘均被 sink 门禁拦下，旧边界仍是合法恢复点。v2 的 abort 语义与 v1 对齐：caller abort 时 `call` 包装抛错、外层 catch 对 abort 直接重抛——被取消的 run 不是一个结果，绝不劣化成 blocked 终态结算并删掉暂停断点。

### 失效与清理

- 断点 schema_version 高于实现支持 ⇒ 拒绝续跑（与 v0.4 版本门同口径）。
- 断点摘要校验失败（审计前缀不匹配、phase 非法、frozen_roster 缺失）⇒ 拒绝续跑，断点保留待人工检查，不自动删除（删断点 = 删恢复能力，必须是人的决定）。
- job 终态结算删断点；`MAX_FINISHED_JOBS` 驱逐前必须先确认该 job 的断点已删除（见终态提交协议），启动对账在裁剪前完成；handoff 轮换流程不碰断点文件。
- volatile 模式：不写断点（与 v0.4 volatile 口径一致：纯内存、无持久承诺）。

## 切片（实现顺序，每片独立 PR + astra 评审）

1. **断点存储 + v1 引擎重进**：`checkpoints.json` 存储（含原子替换、版本门、摘要校验）+ v1 引擎的断点写入点与重进路径 + 阶段内重发规则 + 单元/集成测试（kill -9 模拟、阶段内重发、quota 不重收）。
2. **v2 引擎重进 + 审计前缀**：v2 六阶段的断点写入点、审计前缀摘要与追加规则、frozen 名单与映射的恢复。
3. **接口与收尾**：`resume_deliberation` 工具、`deliberation_status` 的 checkpointed 视图、关闭路径暂停行为、v2 pending 消费、文档（本 spec 状态改 implemented、ROADMAP 第 4 项标注、CLI/MCP 指南）与验收。

## 验收标准

1. **崩溃续跑一致性**：mock provider 驱动的 v1/v2 审议，在第 k 阶段边界后 kill -9 → 重启 → `resume_deliberation` → 终态；已完成阶段输出与不中断运行逐字一致；终态 `callsMade`（报告口径）= 断点种子 + 续跑新尝试，无重复计数；账本级在途调用重复扣账为例外（见恢复语义第 3 条），不在本条断言内。
2. **阶段内重发**：v1 某轮 3 个 deliberator 中 2 个完成时中断（优雅暂停）→ 续跑只补第 3 个调用，前 2 个文本逐字保留；quota 账本无重复记账。
3. **审计前缀**：v2 断点续跑后，审计事件序列 = 前缀（逐字）+ 续跑新事件；前缀事件无重写、无重排；前缀摘要不匹配时续跑被拒。
4. **配置冻结**：断点后改 config.yaml（换 deliberator 的 model/prompt/quota）→ 续跑仍用冻结 roster 完成，不读新配置的请求字段，仅凭据读当前来源；删除旧 deliberator id → 续跑明确失败（不静默换人）。
5. **终态优先与失效**：job 终态后断点已删；伪造/损坏断点（摘要不匹配、版本过高）续跑被拒且不断点不被自动删除。
6. **关闭路径**：已采纳暂停语义——graceful shutdown 后 job 为 checkpointed、可续跑（切片 3 落地，见「关闭路径的行为变更」）。
7. **全量门禁**：既有测试全绿（576 基线不回退）；新增测试用真实临时目录跑文件实现，不以 mock 文件系统冒充；断点写延迟实测（阶段边界写 vs 审议分钟级耗时）记录在实现 PR 中。

## 待决策（对齐后动手实现）

- [x] 关闭路径：已采纳 shutdown 暂停（切片 3 落地）。
- [ ] CLI `witan resume` 是否与 MCP 同批，还是后续切片。
- [x] v2 断点 state 的精确字段集：切片 2 实现期对照 `Ctx` 类型冻结（见 `validateV2CheckpointState`）。
