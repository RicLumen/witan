---
type: spec
status: implemented
owner: Riclumen
last_verified_at: 2026-10-22
applies_to: release/v0.4
---

# Spec：状态持久化与重启恢复（persistence & restart recovery）

> 实现注记（2026-10-22）：已按本 spec 落地——`src/persistence/`（durable-fs/health/state-dir/stores/handoff-log/bootstrap/export)+ JobManager/HandoffStore/QuotaLedger 接线 + CLI `state export` 与 deliberate 持锁。验收测试 `src/persistence/persistence.test.ts`（36 个，真实临时目录；含 kill -9 崩溃重启、shutdown 超时禁写、dispose 失败外层转换落盘（按实例计数的二次 dispose 隔离、自变异校验）、append 故障注入、重放防篡改（含 live/replay 共用字段校验的非法形状全覆盖）、权限收紧、跨进程锁竞争、MCP 完整错误响应标注）覆盖验收 1–8、10。验收 9 体量实测（本机）：典型 v2 结果（30 审计事件）×100 条终态 → jobs.json 2.3MB、整表 fsync 写约 20–26ms；极端体量（300 审计事件）×100 → 15.8MB、约 80–200ms。整表写只发生在 job 终态结算点（审议本身以分钟计），均摊可忽略——结论：维持整表快照，不转增量；若未来出现高频小 job 场景再议。

> 本 spec 对应 [ROADMAP](../../ROADMAP.md) 第 4 项「阶段状态机持久化和重启恢复」。
> 现状：MCP server 的全部状态都在进程内存——`JobManager`（job 与结果）、handoff store（交接单/处置/回执）、`QuotaLedger`（RPM/RPD 计数）。server 重启即全失：查不到昨天的审议结果、交接单蒸发、**RPD 计数清零等于每日限额被重启绕过**。handoff spec 的「存储边界」一节已明确把落盘与保留政策留给本项。
> 评审：astra（medium）四轮——R1：5 P1 / 6 P2 / 1 P3，needs rework；R2 验证关 8/13；R3 再关 4 条；R4 验证余下 4 条（不确定提交口径、quota 验收拆分、job 结算顺序与不确定恢复、停写标注）全关，结论 **ready**。转录存 scratch/persistence-spec-review-r{1..4}.md（不入库）。

## 目标

1. MCP server 重启后，**已确认的事实不丢**（保留上限内的终态 job、全部 handoff 记录、当日 quota 计数）：每条被报告为成功的变更，在返回成功之前已持久提交（见「提交边界」）。终态 job 超过保留上限被驱逐是既定保留政策，不在此承诺内。
2. 崩溃/被杀/断电时**不造假、不吞记录**：进行中的审议不假装恢复；落盘按完整耐久协议写（见「耐久协议」），半写只可能出现在日志尾部且启动时先修复再服务。
3. 给 handoff 记录定**明文保留政策**（第 3 项遗留决策，并入本项）：什么自动删、什么永不自动删、满量时如何归档轮换。
4. 持久层可替换、可测试：内存（volatile）实现保留（测试与显式选择的场景继续用），落盘实现按同一接口注入；两种模式的语义差异在接口上明示，绝不中途静默切换。

## 范围

- `JobManager` 的 job 记录（`src/mcp/jobs.ts`）。
- handoff store 的全部记录（`src/handoff/store.ts`；数据模型不变，见 handoff spec——纯 JSON、id 稳定，按「可持久化」设计）。
- `QuotaLedger` 的计数与已学限额（`src/deliberation/scheduler.ts`）：`dayCount`、`limits`、`lastCallAt`、`cooldownUntil`。
- v2 审计账本不单独落盘：它随 `ConsensusResultV2` 一起存进 job 记录。
- `QuotaScheduler` 的 `totalCalls`/`reservations` **不落盘**：那是单次审议的进程内预算，不是账户事实。

## 非目标

- **审议中途恢复**：本 spec 不做阶段级断点。运行中 job 仍不作为 running 落盘。阶段边界断点与 `resume_deliberation` 由后续的 [checkpoint-resume](../protocols/checkpoint-resume.md) 实现（PR #44–#46），不改本文件的终态恢复语义。
- 跨机器共享状态、多写者并发（单写者由锁保证，见「锁与单写者」）。
- 状态数据的加密、签名、身份认证（与 handoff spec 非目标一致；目录/文件权限见「存储布局」）。
- CLI 一次性 `witan deliberate` / `witan tune` 的 job 落盘（进程即用即走；但两者与 server 共享 quota 纪律，见「锁与单写者」）。
- 数据库引入（SQLite 等）：本项用文件存储；数据量级（单用户本地工具）不支撑引入 DB 的复杂度。

## 设计

### 存储布局

状态目录默认 `~/.witan/state/`（与 `config.yaml` 同级，沿用 `src/config/loader.ts` 的目录约定），可经环境变量 `WITAN_STATE_DIR` 覆盖。目录权限 0700、文件 0600（沿用深审批次 1 的凭据安全口径：审议内容可能含未发表研究材料）。

| 文件 | 内容 | 写入方式 |
| --- | --- | --- |
| `jobs.json` | `{schema_version, jobs: [...]}`，数组序 = 插入序 | 同步原子替换（见「耐久协议」） |
| `handoffs.jsonl` | 事件流，每行一个事件、每行以 `\n` 结尾，事件带 `v: 1` | 同步 append + fsync |
| `quota.json` | `{schema_version, day_counts, limits, pools, last_call_at, cooldown_until}`。`pools` 是按账本键存放的订阅池观测（S4）；旧快照没有该字段时视为没有观测。历史上的 `pool_state: verified` 读入为 `declared`（UAA-L08，不是证据） | 同步原子替换 |
| `lock` | `{pid, started_at}` | 排他创建，退出时删除 |

### 耐久协议（崩溃模型与写顺序）

崩溃模型**包含 OS 崩溃/断电**，不只是进程被杀。因此：

- 原子替换（jobs/quota）：同目录写临时文件 → 写完 **fsync 文件** → rename → **fsync 目录**。只 rename 不 sync 不算持久提交（现有配置写者即无 sync，本项不得沿用其耐久口径）。
- append（handoffs）：一行写完 → **fsync 文件**，之后才许报告成功。新文件首次创建后 fsync 目录。
- 帧规则：一行 = 一个完整 JSON 对象 + `\n`。**已提交事件必然以 `\n` 结尾**；无结尾换行的尾部字节按未提交处理（见「启动顺序」的尾行修复）。

### 提交边界与同步写纪律（R1 P1）

- 全部持久写都是**同步**的，且发生在变更的临界区内：顺序为 **校验 → 落盘 → 改内存 → 返回成功**。校验失败 ⇒ 变更被拒绝、内存不变、向调用方报错——与既有「被拒绝的操作零副作用」同构。**落盘抛错不归此类**：它走「不确定提交与故障停写」的口径（结果可能已上盘，见下节），不承诺零副作用。
  - handoff store 的变更方法本就是全同步临界区（校验→分配 seq→append），事件 append 嵌入同一临界区，天然保序。
  - `QuotaLedger.acquire`：计数自增（与已学限额收紧）先在内存算好新快照、同步落盘成功后才触发 `dispatch` 回调放行调用；落盘失败 ⇒ 回滚内存计数并抛错，**绝不放行未记账的调用**。
  - job 终态落盘点在**终态变更全部完成之后**：状态、最终 progress、驱逐一并结算，再把结算后的终态集合整表落盘（见「JobManager」）。
- 不存在异步写队列，因此不存在写乱序与关机排空问题：进程在任意点死去，磁盘上是「已确认变更的某个前缀」至多再加上正在飞的那一条不确定变更，不会出现更靠后的变更。
- **没有静默降级**：运行中落盘失败 = 该变更失败（见上），不切换模式、不跳过事件（跳过会留下不可重放的历史）。模式只有两种且启动时定死（见「模式与启动顺序」）。

#### 不确定提交与故障停写（R2 修订）

落盘异常未必干净失败：一行可能写了一半、rename 可能已生效但目录 sync 报错。此时该变更的提交结果是**不确定**的，内存与磁盘可能已经分叉。政策：

- 任一变更落盘抛错（含不确定情形）⇒ 进程进入 **persistence-failed 停写态**：此后一切状态变更一律拒绝并报错（`persistence failed; restart to reconcile`），只读查询继续用内存状态服务；一切 status 输出与变更响应标注 `persistence: "failed"`。**绝不在可能分叉的状态上继续写**——继续 append 会把事件接到半截尾巴上、继续快照写会把分叉固化。
- 正在飞的那条变更：向调用方报错为「结果不确定」；quota 路径额外规定——记账结果不确定时**禁止放行**（保守方向）。
- 恢复只走重启：启动校验与尾行修复以**磁盘为准**重建内存（JSONL 截断未提交尾部；快照文件靠 rename 原子性必然是某个完整版本）。不确定的那条变更重启后可能在、可能不在，由 host 按幂等重试自行对账（handoff 的幂等设计正为此）。
- job 终态结算是系统侧观察、不是调用方变更，「先落盘后改内存」对它例外，顺序明示如下：终态结算（状态、最终 progress、驱逐）**整体先作用于内存**（审议确实完成了，假装没完成是另一种造假；轮询方立即看到终态与驱逐结果），随后把结算后的终态集合整表同步落盘。落盘成功 ⇒ 结算 durable。落盘失败 ⇒ 进停写态并全程标注，且该结算的恢复结果**不确定**：rename 可能已生效，重启后该 job 可能原样出现、也可能不存在，一切以磁盘为准——不承诺「重启后必不存在」。若磁盘上是旧快照，被本次结算驱逐的 job 会随旧快照一并回来（它们在旧快照里从未被驱逐），同样以磁盘为准、不是数据错误。

### 模式与启动顺序（R1 P2）

模式二选一，启动时确定、全程不变：

- **durable（默认）**：状态目录可写时必须走此模式。
- **volatile（显式 opt-in）**：仅当环境变量 `WITAN_STATE_VOLATILE=1` 时启用，纯内存、不碰状态目录、不持锁。`deliberation_status`/`handoff_status` 输出与一切变更响应带 `persistence: "volatile"` 标注；这是调用方从一开始就知道的弱模式，不是失败后的退路。

durable 模式启动顺序（任何一步失败 ⇒ 启动失败、不提供服务、不写任何状态文件、释放已持锁）：

1. 排他创建 `lock`（已存在 ⇒ 报错退出，指明路径与占用 pid；崩溃残留锁由用户确认后手删）。
2. 读取并校验全部已有状态文件：版本门（见「版本与迁移」）、JSONL 语义校验（见「重放契约」）。文件不存在 = 空状态（首次运行）；**文件存在但读不出/校验不过 = 启动失败**，绝不以空状态顶替既有事实。
3. 尾行修复（唯一允许的启动期写）：按帧规则截断未提交尾部至最后一个已提交边界，记 stderr 诊断（含截断字节数）。
4. 回灌内存（jobs / handoff store / quota ledger），开始服务。
5. 正常退出时删除 `lock`；启动失败路径同样删除本次创建的 `lock`。

只读目录在 durable 模式下会在第 1 步失败——这是有意的：报错信息提示「目录只读；如确要无持久运行，设 `WITAN_STATE_VOLATILE=1`」，由人显式选择，而不是系统替人降级。

### JobManager

- 只落**终态** job（completed / partial / blocked / failed / timeout）。`timeout` 是 `max_duration_ms` 中止后的终态，带错误说明、没有协议结果。running 不落盘：它不是事实，是进程内活动。
- 落盘时机：job 的终态结算（状态 + 最终 progress + 驱逐）全部完成后，整表同步快照。覆盖全部终态路径，包括运行失败的外层转换。终态量级 ≤ 保留上限，整表写足够便宜（体量实测见验收 9）。
- 回灌：终态 job 按文件数组序装回内存表（数组序 = 插入序，保住「finishedAt 相等时以插入序定驱逐先后」的现有口径），继续受 `MAX_FINISHED_JOBS = 100` 与「最旧终态先驱逐」管辖——跨重启驱逐口径与内存一致。
- 回灌后 `create_handoff` 按既有「先查 handoff store、再查 job」顺序工作，job 被驱逐后建单仍命中旧单（既有语义跨重启保持）。

### Handoff store（append-only 事件流）

事件信封：`{v: 1, seq_global, at, kind, payload}`——payload 嵌套在 `payload` 键下（下表按 kind 列其内容）。`seq_global` 全局单调（启动时恢复高水位），用于排序与诊断。四种事件的 payload 是**存入 store 的记录原文**，重放走专用恢复路径——不经过公开变更 API、不查 job、不生成新 id/时间、不再写日志：

| kind | payload（记录原文） | 重放动作 |
| --- | --- | --- |
| `handoff_created` | 完整 `Handoff` 对象（id、created_at、job_id、digest、冻结快照、原生 actions） | 装入 byId + byJob |
| `host_action_added` | `{handoff_id, action}`（完整 `HandoffAction`，含 `added_seq`） | append 到该单 actions |
| `disposition_recorded` | `{handoff_id, disposition}`（完整 `StoredDisposition`，含 `seq`） | append 到该单 dispositions |
| `receipt_recorded` | `{handoff_id, receipt}`（完整 `StoredReceipt`，含 `seq`） | append 到该单 receipts |

#### 重放契约（R1 P2）

- 高水位恢复：每单 `lastSeq` = 其 host actions 的 `added_seq`、dispositions、receipts 三个流的 seq **最大值**（三者共用同一分配器，见 store 现实现）；`seq_global` 高水位 = 文件最大值。
- 语义校验（任一不过 ⇒ 启动失败、文件不改）：`v` 已知、kind 已知；每种事件的 payload 按 handoff spec 数据模型做字段/类型校验（必填齐备、digest 格式合法）；`seq_global` 全文件严格递增；非 create 事件引用的 handoff 必须已 create；同一 handoff 不得重复 create；**`job_id` 跨 create 事件唯一**（一 job 一单，byJob 不许撞）；每单内 seq 在三流合并口径下严格递增；action_key 在单内不重复；disposition/receipt 必须引用该单已存在的 action_key，其 id 与 attempt 唯一性与内存规则一致。兜底一条：**内存 store 对同一操作会拒绝的历史，重放同样拒绝**——重放校验集 = 内存不变量集，不另立宽松标准。
- 幂等在重放后照常成立：判定基于恢复出的记录本身，按既有「提交字段规范比较、seq 不参与比较」口径（store 现实现即如此）；**幂等重试不写新事件**（命中既有记录直接返回，与内存路径一致）。
- 本项**不做日志压缩**（`compact` 不进接口）：保留政策是全量留存，压缩与之矛盾；文件增长由归档轮换处理（见保留政策）。

#### 保留政策（第 3 项遗留决策，本项拍板）

- **handoff 记录永不按时间自动删除。** 理由：回执是执行审计链，量级小（单用户、日均个位数交接单），删除审计记录的代价远高于磁盘占用。
- 唯一的量级上限：handoff 总数软上限 10,000 单。判定点在**既有单查询之后**：已建单的 `create_handoff` 重试永远原样返回（job 已驱逐亦然），已达上限只拦**真正的新建单**；已达上限时既有单的 disposition/receipt 追加照常可用。
- 归档轮换（受支持的人工流程，解开上限死结）：停 server → `witan state export` 导出并校验 → 把 `handoffs.jsonl` 改名归档（文件不在原路径即以空日志重启，`seq_global` 从 0 重新计——归档文件自成一段历史）→ 重启。导出本身不解锁上限，轮换才解锁；本项不提供自动轮换与 prune 命令（原 Q2 就此定案：不做 prune，轮换走人工流程）。
- **轮换 = 已归档单的操作性保证终止（明示代价）**：轮换后，归档单的「create 重试返回既有单」与「按 id 追加报告」都不再成立——预留 job 的 create 会建**新单**（job 记录还在时）或报错（job 已驱逐时），对归档 id 的 disposition/receipt 报告按未知 id 拒绝。归档单的历史真实性靠导出文件保存，不靠在线查询。因此轮换前置条件写进操作流程：**只在无未结清交接单时轮换**（或明知代价并接受）。导出文件带 `max_seq_global` 字段标明本段历史的轮换点。

### QuotaLedger

落盘表示与内存映射同构（key = `group:<组名>` 或 `participant:<id>`，与 scheduler 现有键规则一致）：

```
{
  schema_version: 1,
  day_counts:     { [key]: { day: "YYYY-MM-DD"（UTC）, count } },
  limits:         { [key]: { rpm?, rpd? } },
  last_call_at:   { [key]: epoch_ms },
  cooldown_until: { [key]: epoch_ms }
}
```

- **记账日语义**：以放行时刻的 UTC 日期为准。acquire 的等待循环每次重试都按现有实现重算当天日期——等待跨午夜时，计数落在放行那天。**落盘后、放行前再查一次日期**：同步写再快也可能跨午夜；若记账日 ≠ 当前 UTC 日，把这笔计数迁到当前日（旧日减一、新日加一）并重新落盘，然后才放行——不许出现「昨天的额度买今天的调用」。
- **已记账未放行也算数**：记账落盘与放行之间崩溃，会留下一笔「记了账但调用没发生」的计数。它**保留不退**（保守方向）：RPD 是上限保护，少用一次的代价远小于绕过一次。
- **收紧的限额即时落盘**：限额取严合并发生在排队之前（现有实现）；学到更严限额的瞬间就把快照（含新限额、计数不变）同步落盘，落盘失败 ⇒ 本次 acquire 直接失败、不放行。不许靠「以后会重新学到」——重启后先来的可能是更松的别名，取严事实必须先于任何放行落盘。这样即使该次 acquire 随后失败/被取消，收紧也已 durable。
- **未放行的预留不落盘**：ledger 层没有预留概念（计数即放行）；`QuotaScheduler` 的 reservations 不在本项范围（见「范围」）。
- `lastCallAt`/`cooldownUntil` 一并落盘（R1 P2 纠正：丢弃它们不是「保守等待」而是**绕过** RPM 间隔与 Retry-After 冷却）。回灌时已过期的时间戳自然失效，无需特殊处理；效果：重启不重置节流。
- 回灌：`day_counts` 中非今天的条目丢弃（进程长跑跨日时，内存条目同样按「存的 day ≠ 今天 ⇒ 计数 0」处理，与现实现一致，落盘不改变这一点）；`limits` 全量回灌（取严语义跨重启保持）。

### 恢复语义（重启时各状态的去向）

| 重启前状态 | 重启后 |
| --- | --- |
| 终态 job（保留上限内） | 原样可查（含 v1/v2 结果与审计账本） |
| running job | **不存在**——不落盘即不存在。host 轮询得到「job 不存在」，与驱逐后查询同一口径；绝不伪造 interrupted 结果 |
| timeout job | 终态可查：运行已中止，无协议结果。断点在结算时删除，不能靠这条记录续跑 |
| handoff 记录 | 全量重放恢复，id/seq/幂等语义保持 |
| quota 计数与节流 | 当日计数延续；RPM 间隔与冷却延续 |

running job 不落盘是刻意取舍：伪造一条「interrupted」终态记录会让 host 误以为审议有结论可建单；「不存在」是诚实且与现有驱逐语义同构的答案。host 的正确动作是重新发起 `deliberate`。

### 版本与迁移

- 每个状态文件带版本：JSON 文件为 `schema_version`，JSONL 为每事件 `v`。
- 读到**更高**版本：启动失败，报错指明文件与版本——旧二进制不得改写新格式。
- 读到更低版本：仅当存在显式迁移函数时自动迁移；无迁移函数则同样启动失败。本项交付时只有 v1，不预置迁移框架（YAGNI），但版本检查从第一天就有。
- 损坏（非尾行半写的任何校验失败）：启动失败、报错指明文件与行号，**不自动清空重建、不改动原文件**（尾行截断是唯一例外，且只截未提交尾部）。

### 锁与单写者（R1 P1，原 Q1 定案）

- **同一状态目录同时只有一个写者**，由 `lock` 排他保证，MCP server 与 CLI 共用同一把锁：
  - MCP server：启动持锁、全程持有、退出释放。
  - CLI `witan deliberate` 与 `witan tune`（会消耗 quota）：启动时持锁，锁被占 ⇒ 报错退出（说明已有写者在运行、共享账户 quota 不能并发记账）。`tune` 在花费确认之后、第一次模型调用之前持锁，跑完整张网格；完成、失败和中断都释放。`--mock` 不记账、不持锁。`WITAN_STATE_VOLATILE=1` 不持锁、不落盘，但本次进程内的网格仍共用一本内存账。last-writer-wins 方案**否决**：整表覆盖会吞掉另一进程的多次记账与收紧限额，不是「少记个别计数」。
  - CLI `witan state export`：只读，不持锁（见「接口影响」的并发读口径）。
- 一次性 CLI 命令的 job 不落盘（非目标），但其 quota 记账走同一 `quota.json`、同一提交纪律。

## 接口影响

- MCP 工具形状**不变**：`deliberate` / `deliberation_status` / handoff 五工具的参数与返回结构不动；附加字段只有两种情形——volatile 模式全程带 `persistence: "volatile"`，durable 模式平时不加字段、但进入停写态后一切响应带 `persistence: "failed"`（老 host 忽略即可，新 host 据此知道结果可能未 durable）。
- 新增 CLI：`witan state export [--out <file>]`。导出格式为**物化状态**的版本化 JSON：`{export_version: 1, exported_at, consistency: "per-file visible snapshot", max_seq_global, jobs: [...], handoffs: [...]}`（handoffs 为完整记录，含快照/处置/回执，与 `handoff_status` 导出同源）。并发读口径**如实标注**：export 不持锁、读的是文件当前可见内容并按启动同款校验读到最后一条完整记录为止；一行事件在 fsync 完成前就可能已可见，所以导出**可能包含**写方尚未确认的变更、也可能漏掉导出开始后才确认的变更——它是归档快照，不是事务性读，更不是「已提交边界」的证明。
- 配置 schema 不动：状态目录只经 `WITAN_STATE_DIR` / `WITAN_STATE_VOLATILE` 两个环境变量控制。

## 验收标准

1. **job 跨重启**：mock 审议跑出终态 → 杀 server → 重启 → `deliberation_status` 查到同一结果（深相等）；running 中杀 server → 重启后查该 job 返回不存在；终态结算的全部路径（含外层失败转换）落盘结果一致。
2. **handoff 跨重启**：建单 + host 行动项 + disposition + receipt → 重启 → `handoff_status` 导出深相等；重启后再报同 id 同载荷仍幂等且**不产生新事件行**、同 id 异载荷仍冲突拒绝；新事件 seq 在旧高水位之后单调递增（host action 与 disposition/receipt 共用分配器的高水位都正确恢复）。
3. **quota 跨重启**：RPD=2 跑满 2 次 → 重启 → 第 3 次仍被拦；落盘失败注入 ⇒ acquire 报错且调用未放行、内存计数已回滚；等待跨午夜（假时钟）⇒ 计数落放行日；**注入「落盘耗时跨午夜」⇒ 放行前再查日期并把计数迁到放行日后才放行**；学到更严限额且即时落盘**成功** ⇒ 重启后先以更松别名 acquire 也不得突破已收紧限额；限额落盘**失败** ⇒ acquire 失败、不放行、进停写态，重启后恢复的是磁盘上实际存在的快照（不承诺失败的那次收紧存续）；记账后、放行前杀进程 ⇒ 重启后该计数仍在（不退）；重启后 RPM 间隔/冷却未到期仍生效。
4. **崩溃一致性**：JSONL 尾行截断半截 ⇒ 启动成功、尾部被截断修复、有诊断、其余记录完整；修复后继续 append 多条 → 再重启 → 全部事件完整（无中间损坏）；完整行（带 `\n`）内容损坏 ⇒ 启动失败且原文件未被改动；有效 JSON 但缺结尾 `\n` 的尾行按未提交截断；**运行中注入 append 半写失败 ⇒ 进程进停写态、后续变更全部拒绝、重启后半截被截断且失败事件不以半条形态存在**；语义校验反例集（重复 job_id 建单、seq 回退、引用不存在的 action_key、payload 缺字段）逐一启动失败且文件未被改动。
5. **版本门**：任一状态文件版本改为 99 → 启动拒绝、报错含文件名与版本号、文件未被改动、锁已释放。
6. **保留政策**：预置 10,000 单 → 已有单的 `create_handoff` 重试仍返回既有单（其 job 已驱逐的情形一并测）、其 disposition/receipt 仍可追加、新建单报错且无任何一单被删；终态 job 超 100 时跨重启驱逐口径与内存一致（最旧先逐、finishedAt 并列时插入序定先后）。
7. **模式诚实**：只读状态目录 + durable ⇒ 启动失败且报错指明原因与 volatile 的显式开启方式；`WITAN_STATE_VOLATILE=1` ⇒ 纯内存运行、全部变更响应带 `persistence: "volatile"`、状态目录无任何文件产生；运行中磁盘写满注入 ⇒ 受影响变更报错、进程进 `persistence: "failed"` 停写态（后续变更拒绝、只读可用、标注齐全），重启修复后磁盘历史可完整重放、停机期间无任何新事件写入。
8. **锁**：第二个 server 同目录启动 ⇒ 报错退出并指明锁路径与占用 pid；server 运行中 CLI `deliberate` 或 `tune` 同目录 ⇒ 报错退出；server 退出后锁消失、CLI 可运行且其 quota 记账被随后启动的 server 读到。
9. **全量门禁与体量**：既有测试全绿（452 基线不回退，volatile 模式即现有内存路径）；新增持久层测试用真实临时目录跑文件实现，不以 mock 文件系统冒充；用真实体量结果（大审计账本的 v2 结果 ×100）实测整表快照字节数与单次 fsync 写延迟，记录在实现 PR 中——若单次终态写超过 100ms 再议增量方案（原 Q3 就此定案：先整表、实测说话）。
10. **轮换与导出**：export 文件含 `max_seq_global` 与 `consistency` 标注、内容通过启动同款校验；按流程轮换后重启 ⇒ 新日志从空起、旧单 create 重试建新单/报未知（按 job 是否还在）、对归档 id 的报告被拒——与保留政策的「保证终止」明示一致，不出现静默串单。

## 已定案（原待决问题）

- **Q1（CLI 与 server 的 quota 并发）**：否决 last-writer-wins；两者共用状态目录排他锁，锁被占即报错。见「锁与单写者」。
- **Q2（prune）**：不做 prune 命令；上限解锁走「导出 → 改名归档 → 重启」的人工轮换流程。见保留政策。
- **Q3（整表快照体量）**：先整表同步写；实现期以真实体量实测，超阈再议。见验收 9。
