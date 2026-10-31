---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-22
applies_to: release/v0.4
---

# Spec：Host 行动交接与执行回执协议（handoff & receipts）

> 实现注记（2026-10-22）：已按本 spec 落地——`src/handoff/`（digest/store/tools）+ MCP 五工具接线（cli.ts）。astra 实现评审两轮（R1 无 P1、3 P2/2 P3 → R2b 验证全关）：入库前递归 JSON-only 校验（参数层+store 边界+快照三处）、稀疏数组规范化、仓库 MCP smoke 脚本已扩展 stdio 全链（create→add→disposition→receipt→status）。375 测试通过。

> 本 spec 对应 [ROADMAP](../../ROADMAP.md) 第 3 项，**2026-10-21 重定范围**：原「Executor 进程运行器」改为本协议。定界依据：产品心智模型（老板与智囊团——host 拍板并亲自执行，witan 只审议）+ astra 定界咨询。两版协议的行动项均为纯文本（v1 `ActionItem{id,title,detail,owner,verification}`、v2 `ConsensusActionItem{id,text,owner,risk_refs,verification?}`），无可执行载荷；「合议确认了散文」不构成对任何进程的授权。真正的闭环缺口是**执行记账**：host 执行/拒绝/搁置了什么，目前无结构化回执可追溯回决策包。
> 评审：astra（medium）R1，8 条意见（2 P1 / 5 P2 / 1 P3）已并入；R2 验证关 5 条，余 3 条（双侧命名空间标签、receipt 的 package_digest 字段与比较口径、拒绝无副作用全局化）已在本版补严。

## 目标

在合议结果之上加一层附加（additive）协议：witan 把一次合议的决策包**快照**交接给 host，host 把逐项处置（disposition）与执行回执（receipt）报回，witan 只做**校验与对账**（引用完整性、幂等、防冲突），使每个行动项的后续状态可追溯——witan 永不执行任何动作。

## 红线（不可协商）

1. **witan 永不执行**：本协议不启动进程、不调用工具、不产生副作用。disposition/receipt 都是 host 的记录动作，不触发任何工作。
2. **禁止假闭环**：一切状态只陈述「host 报告了什么」。某项无任何报告 = 未报告（unreported），**不等于未执行**；有 disposition 无 receipt = 已处置、执行未报告；回执 `succeeded` = host 如此报告，**不等于** witan 核实过结果（host 自行核实并附证据时，那是 host 的 verification 声明，不是 witan 的背书；证据的存在不改变这一点）。
3. **散文不授权**：共识、确认包、disposition 都不是执行授权；执行授权永远在 host 侧，本协议不表示它、不传递它。
4. **不改合议 schema**：交接层从 job 结果**派生快照**，不修改 v1/v2 的结果与行动项类型；v1 冻结区（`src/deliberation/`）不碰。实现放新模块 `src/handoff/`。

## 数据模型

### 决策包快照与摘要（R1 P1 修订）

`deliberation_status` 的返回不是可摘要的不可变契约（形状随 job 状态变化、含生命周期元数据、且 MCP 还有文本封套）。因此 digest 的输入是一个**本协议定义的、版本化的快照对象**，与传输封套无关：

```
snapshot = {
  digest_version: 1,
  protocol: 'v1' | 'v2',
  native_status: string,        // 结果原生状态原样（v1: completed/partial/blocked…；v2: 含 deadlock，不用 job 层 rollup）
  actions: [ <原行动项对象，逐字深拷贝> ]   // 按结果中的原顺序
}
```

- `digest` = sha256（hex）of 规范 JSON(snapshot)：对象键递归字典序、数组保序、字符串/数字按 `JSON.stringify` 规则编码、UTF-8。快照里不含 job 元数据、不含时间戳——同一结果在任何时刻复算都应得到同一 digest（验收含黄金向量）。
- 快照在建单时**深拷贝冻结**并存入交接单；`handoff_status` 原样返回，host 可独立复算校验。host 侧新增的行动项**不进**快照、不影响 digest。

### Handoff（交接单）

```
{
  handoff_id: string,          // 'h_' + 随机 id
  created_at: string,          // ISO, witan 侧时间
  job_id: string,
  digest: string,
  snapshot: { digest_version, protocol, native_status, actions },
  actions: HandoffAction[],    // 原生项（来自快照）+ host 追加项
  dispositions: Disposition[],  // 按 seq 升序
  receipts: Receipt[]           // 按 seq 升序
}
```

### HandoffAction

```
{
  action_key: string,          // 原生项: `${handoff_id}:native:${source_action_id}`；host 项: `${handoff_id}:host:${source_action_id}`（双侧都打标签，命名空间构造上不交叠——原生 id 即便字面以 `host:` 开头也不会与 host 项撞 key）
  source_action_id: string,
  host_added: boolean,
  source: object,              // 原生项 = 快照中的原行动项；host 项 = host 提交的对象
  added_by?: string,           // 仅 host 项：提交 host 标识
  added_seq?: number           // 仅 host 项：到达序
}
```

v1 的 action id 是位置生成的（`action-N`，单份结果内唯一、跨 job 可重复）——`action_key` 以 handoff 为命名空间正为于此。

### Disposition（处置事件，append-only）

```
{
  handoff_id: string,
  disposition_id: string,      // host 生成，本 handoff 内唯一
  action_key: string,
  disposition: 'accepted' | 'declined' | 'deferred' | 'needs_human',
  host: string,                // host 自报标识（如 'codex'）；本协议不做身份认证（MCP 为本地 stdio、与 server 同信任域，明示即可）
  at: string,                  // host 时间戳（仅记录，不参与排序）
  note?: string
}
```

一个 action 可有多条 disposition；**当前处置 = 按 server seq 的最后一条**。

### Receipt（执行回执）

```
{
  handoff_id: string,
  receipt_id: string,          // host 生成，本 handoff 内唯一
  package_digest?: string,     // 可选回带：给了必须等于交接单 digest；属于提交载荷，参与规范比较
  action_key: string,
  attempt_id: string,          // host 生成，本 action 内唯一
  host: string,
  at: string,
  outcome: 'succeeded' | 'failed' | 'partial' | 'unknown',
  summary?: string,
  evidence: [{ kind: string, ref: string, note?: string }],
  verification?: { method: string, by: string }   // host 侧核实声明；缺省 = 仅报告
}
```

**attempt 语义（R1 P2 修订）**：attempt = host 建模的一次执行努力；每个 attempt **只收一条 receipt，在该 attempt 结束时提交**（outcome 含 `partial` 即为此设）。执行中的进展更新不是 receipt（host 可用 disposition note 或等 attempt 结束）。本期不做「回执修订」机制。

## 生命周期与建单资格（R1 P2）

| job 状态 | 结果物化 | 可建单 |
| --- | --- | --- |
| v1 completed / partial / blocked | 有 result | ✅ |
| v2 completed / blocked / deadlock（job 层显示 partial，原生状态保留 deadlock，actions 可能为空） | 有 resultV2 | ✅ |
| running（尚无结果） | 无 | ❌ 报错，不建单 |
| timeout（`max_duration_ms` 已中止，无协议结果，不会事后补上结果） | 无 | ❌ 报错，不建单 |
| failed 且无结果 | 无 | ❌ |

- **冻结**：首次建单成功即冻结快照；此后 job 结果对象再变（不存在此路径，但防御性地）不影响交接单。
- **幂等与驱逐**：一 job 一单。重复 `create_handoff` **先查既有交接单**（按 job_id），有则原样返回——即使 job 已被 JobManager 驱逐；无交接单且 job 不存在/无结果 → 报错。交接单持有自己的快照副本，独立于 job 生命周期。

## 接口（MCP 工具；数据形状与传输无关）

首个载体是 MCP（产品主入口）。CLI 文件流不在本期（形状为纯 JSON，未来加文件载体不改 schema）。

| 工具 | 输入 | 行为 |
| --- | --- | --- |
| `create_handoff` | `{ job_id }` | 按生命周期矩阵建单或返回既有单。 |
| `add_host_action` | `{ handoff_id, source_action_id, source, host }` | 追加 host 行动项（host 命名空间）。同 id 同载荷重试 → 幂等返回既有项；同 id 异载荷 → 冲突拒绝。与原生项 id 相同不冲突（命名空间不同），但会在视图中以 `host:` 前缀明确区分。 |
| `report_disposition` | disposition 事件 | 校验后 append（规则见下）。 |
| `report_receipt` | receipt | 校验后记录（规则见下）。 |
| `handoff_status` | `{ handoff_id }` | 返回完整交接记录 + 逐项对账 rollup（schema 见下）。 |

receipt 与 disposition **互相独立**：receipt 可先于任何 disposition 到达，也可在 declined/deferred/needs_human 之后到达（host 改主意或事后补报都合法）；receipt 的到达**不推断、不改写** disposition，反之亦然。

## 对账 rollup（`handoff_status` 的派生部分，恒为 host-reported 语义）

```
{
  handoff: <完整交接记录>,
  rollup: {
    per_action: [{
      action_key, host_added,
      current_disposition: string | null,   // seq 最新 disposition，无则 null
      latest_outcome: string | null,        // seq 最新 receipt 的 outcome，无则 null
      receipt_count: number,
      reported: boolean                     // 有任一 disposition 或 receipt
    }],
    counts: { actions, reported_actions, receipts, dispositions }
  }
}
```

不设「已完成/未执行」之类断言性汇总字段。

## 校验、幂等与并发（R1 P2 修订）

- **严格 schema**：事件字段以本 spec 为准；未知字段拒绝；可选字段缺省 ≡ 未提供，`null` 不当作缺省（拒绝）。字符串逐字比较，不做 trim/归一化。**规范比较** = 对通过校验的事件对象按字段集逐字段深相等（对象键序无关，数组有序）。
- **引用完整性**：`handoff_id` 必须存在；`action_key` 必须属于该单。receipt 可选回带 `package_digest`，给了必须与交接单 digest 一致，不一致拒绝。
- **幂等作用域**：`receipt_id`、`disposition_id` 均以 **handoff 为作用域**唯一（host 可在不同交接单间复用编号）。同 id + 同载荷（规范比较）→ 幂等接受，返回既有记录，**不产生新 seq、不改计数与 rollup——对任意历史事件的重报都成立**，不只是最近一条。同 id + 异载荷 → 冲突拒绝，状态不变。
- **attempt 唯一**：同 action 内 `attempt_id` 已被其他 receipt 使用 → 拒绝（幂等重报走 receipt_id 分支）。
- **提交字段与 server 字段**：事件的身份与规范比较只看**提交字段**（含可选的 `package_digest`——重试时增删或改动它即异载荷）。server 记录时附加 `seq`，导出包含 seq，但 seq 不参与载荷比较。
- **拒绝无副作用**：任何被拒绝的操作（校验失败/冲突/未知引用）不得改变 store；统一验收口径 = 操作前后 `handoff_status` 导出深相等。
- **原子性**：store 的「校验 → 分配 seq → append」必须是无 await 的同步临界段（MCP server 的 handler 是并发分发的，交错只能发生在 await 点）；每个事件记录后带 server 分配的 `seq`（单内单调递增），导出时包含 seq。
- **多写者策略**：**last-report-wins（按 server 接受序），跨 host 同等适用**。全部事件保留在日志中（后到者只影响派生出的 current 值，不删除历史）。这是明示选择：本地 stdio 单用户信任域内，host 间的意图冲突由 host/用户裁决，witan 只保证账目完整可查。

## 存储边界

- 记录存 MCP server 进程内存（与 JobManager 同生命周期）；`handoff_status` 可导出完整记录 JSON。
- **不承诺持久与恢复**：server 重启即失；host 要留存就自行导出。这是第 4 项（持久化）的地盘——本 schema 按「可持久化」设计（纯 JSON、id 稳定），但本期不实现落盘。
- HIL（第 5 项）：`needs_human` 在此只是一个 disposition 值；指派、通知、恢复执行的编排归 host/第 5 项，witan 不发明内部审批流。

## 非目标

- 任何进程执行、命令生成、沙箱、调度、自动重试/回滚（未来若做，是独立 opt-in 扩展，另行立项，且执行请求必须由 host 逐字给出并授权——永不从散文推断命令）。
- 对执行结果的独立核实（witan 不查证 host 的回执真伪）。
- CLI 载体、跨进程/跨机器传输、身份认证与签名、回执修订流。

## 验收标准

1. **建单与摘要**：对 mock 的 v1 completed job、v2 job（含 deadlock 空 actions）各建单成功；快照 actions 与结果行动项逐字段深相等；digest 用独立实现按本 spec 规范复算一致（含一组黄金向量：固定快照 → 固定 digest）；同 job 二次建单返回同一 `handoff_id` 且状态深相等；job 被驱逐后二次建单仍返回既有单。
2. **资格矩阵**：running、timeout、failed 且无结果 → 报错且无记录。timeout 是中止终态，不会事后补上协议结果。有结果的 completed/partial/blocked（及 v2 的对应 job）可建单。
3. **disposition**：四种值均可记录；同 action 多条时 current 取 seq 最新；未知 action_key 拒绝；同 id 幂等/冲突两分支；**历史** disposition 重报不改 seq/计数/rollup。
4. **receipt**：正常记录；同 id 同载荷幂等（含历史重报）；同 id 异载荷拒绝且导出状态与操作前深相等；attempt_id 被占 → 拒绝；未知 handoff/action → 拒绝；回带错误 digest → 拒绝。
5. **host 行动项**：追加后 `host_added: true`、key 带 `host:` 标签（原生项带 `native:` 标签）；与原生同 id 不冲突，原生 id 字面为 `host:x` 时与 host 项 id `x` 也不冲突（专项用例）；同 id 同载荷重试幂等、异载荷冲突拒绝；可正常收 disposition/receipt；不进快照、digest 不变。
6. **独立性组合**：receipt 先于 disposition、receipt 在 declined 之后各一份，均成功记录且互不改写对方派生值。
7. **对账场景**（一项 succeeded 附 evidence+verification、一项 deferred、一项零报告）：rollup 逐项反映；第三项 `reported: false`；输出中无断言其「未执行」的字段或文案。
8. **并发**：并发提交同一 receipt 两份 → 只落一条、seq 只增一次；并发提交同 action 的两条不同 disposition → 两条都在日志、current 为后接受者。
9. **MCP 端到端 smoke**：`tools/list` 含 5 个新工具；经 stdio 完成 建单→处置→回执→对账 全链。
10. **零执行**：`src/handoff/` 不 import `child_process`、不 import provider 层（静态检查）；且测试中以守卫替身驱动 handler，任何 provider/执行入口被调用即失败（评审检查项，写入实现 PR 自查清单）。
