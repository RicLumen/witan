---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-10-21
applies_to: release/v0.4
---

# Spec：Host 行动交接与执行回执协议（handoff & receipts）

> 本 spec 对应 [ROADMAP](../../ROADMAP.md) 第 3 项，**2026-10-21 重定范围**：原「Executor 进程运行器」改为本协议。定界依据：产品心智模型（老板与智囊团——host 拍板并亲自执行，witan 只审议）+ astra 定界咨询。两版协议的行动项均为纯文本（v1 `ActionItem{id,title,detail,owner,verification}`、v2 `ConsensusActionItem{id,text,owner,risk_refs}`），无可执行载荷；「合议确认了散文」不构成对任何进程的授权。真正的闭环缺口是**执行记账**：host 执行/拒绝/搁置了什么，目前无结构化回执可追溯回决策包。

## 目标

在合议结果之上加一层附加（additive）协议：witan 把一次合议的决策包**交接**给 host，host 把逐项处置（disposition）与执行回执（receipt）报回，witan 只做**校验与对账**（referential integrity、幂等、防冲突），使每个行动项的后续状态可追溯——witan 永不执行任何动作。

## 红线（不可协商）

1. **witan 永不执行**：本协议不启动进程、不调用工具、不产生副作用。disposition/receipt 都是 host 的记录动作，不触发任何工作。
2. **禁止假闭环**：一切状态只陈述「host 报告了什么」。无回执 = `unreported`，**不等于未执行**；回执 `succeeded` = host 如此报告，**不等于** witan 核实过结果（host 自行核实并附证据时，记为 host 的 verification，不是 witan 的背书）。
3. **散文不授权**：共识、确认包、disposition 都不是执行授权；执行授权永远在 host 侧，本协议不表示它、不传递它。
4. **不改合议 schema**：交接层从 job 结果**派生**，不修改 v1/v2 的结果与行动项类型；v1 冻结区（`src/deliberation/`）不碰。实现放新模块 `src/handoff/`。

## 数据模型

### 决策包引用与摘要

- `package: { protocol: 'v1' | 'v2', job_id: string, digest: string }`
- `digest` = 对 `deliberation_status` 返回的**固定形状结果对象**做规范 JSON 序列化后的 sha256（hex）：规范序列化 = 对象键递归字典序、数组保序、UTF-8、无多余空白。摘要绑定的是 host 实际拿到的那份结果。

### Handoff（交接单）

```
{
  handoff_id: string,          // 'h_' + 随机 id
  created_at: string,          // ISO, witan 侧时间
  package: { protocol, job_id, digest },
  native_status: string,       // 结果的原生状态（v1 status / v2 status），原样保留
  actions: HandoffAction[]
}
```

### HandoffAction

```
{
  action_key: string,          // `${handoff_id}:${source_action_id}`，全局唯一定位
  source_action_id: string,    // 来源行动项的 id（v1 id 可能跨 job 重复，故必须经 action_key 定位）
  host_added: boolean,         // false = 来自合议；true = host 后加（见 add_host_action）
  source: object               // 原行动项的逐字快照（v1/v2 各自原字段，不做归一化改写）
}
```

### Disposition（处置事件，append-only）

```
{
  disposition_id: string,      // host 生成，handoff 内唯一
  action_key: string,
  disposition: 'accepted' | 'declined' | 'deferred' | 'needs_human',
  host: string,                // host 自报标识（如 'codex'）；本协议不做身份认证（MCP 为本地 stdio、与 server 同信任域，明示即可）
  at: string,                  // host 时间戳
  note?: string
}
```

一个 action 可有多条 disposition 事件；**当前处置 = 按到达序（server seq）最后一条**，不用 host 时钟排序（时钟不可比）。

### Receipt（执行回执）

```
{
  receipt_id: string,          // host 生成，全局唯一（store 内）
  action_key: string,
  attempt_id: string,          // host 生成，同一 action 内唯一；一个 attempt 只收一条 receipt（进展更新 = 新 attempt）
  host: string,
  at: string,
  outcome: 'succeeded' | 'failed' | 'partial' | 'unknown',
  summary?: string,
  evidence: [{ kind: string, ref: string, note?: string }],
  verification?: { method: string, by: string }   // host 侧核实声明；缺省 = 仅报告
}
```

## 接口（MCP 工具；数据形状与传输无关）

首个载体是 MCP（产品主入口）。CLI 文件流不在本期（形状为纯 JSON，未来加文件载体不改 schema）。

| 工具 | 输入 | 行为 |
| --- | --- | --- |
| `create_handoff` | `{ job_id }` | job 须已有物化结果（v1 或 v2）；运行中/无结果 → 报错且不建单。**幂等**：同一 job 重复调用返回同一张交接单（一 job 一单）。 |
| `add_host_action` | `{ handoff_id, source_action_id, source, host }` | host 往交接单追加自己新增的行动项，落盘即标 `host_added: true`；与合议行动项在一切视图中可区分。 |
| `report_disposition` | disposition 事件 | 校验引用后 append；未知 handoff/action → 报错。 |
| `report_receipt` | receipt | 校验引用与唯一性后记录（幂等/冲突规则见下）。 |
| `handoff_status` | `{ handoff_id }` | 返回完整交接记录 + 逐项对账 rollup + 全单计数摘要。 |

### 对账 rollup（派生视图，恒为 host-reported 语义）

每项：`{ action_key, host_added, current_disposition: <最新处置|null>, latest_outcome: <最新 receipt 的 outcome|null>, receipt_count }`。
覆盖语义只有一个派生标签：`coverage: 'unreported' | 'reported'`——有任一 disposition 或 receipt 即 reported。**不设**「已完成/未执行」之类断言性汇总字段。

## 校验与对账规则

- **引用完整性**：receipt/disposition 的 `handoff_id`、`action_key` 必须存在；receipt 可选回带 `package_digest`，给了就必须与交接单一致，不一致拒绝。
- **回执幂等**：相同 `receipt_id` + 规范化后载荷逐字相同 → 幂等接受（返回既有记录）；相同 id + 载荷不同 → **冲突拒绝**，store 不变。
- **attempt 唯一**：同一 action 内 `attempt_id` 重复（且非上一条的幂等重报）→ 拒绝。
- **disposition 幂等同理**：`disposition_id` 在 handoff 内唯一；同 id 同载荷幂等、同 id 异载荷冲突拒绝。
- **到达序权威**：每张交接单维护单调 seq，「最新」一律按 seq，不按 `at`。

## 存储边界

- 记录存 MCP server 进程内存（与 JobManager 同生命周期）；`handoff_status` 可导出完整记录 JSON。
- **不承诺持久与恢复**：server 重启即失；host 要留存就自行导出。这是第 4 项（持久化）的地盘——本 schema 按「可持久化」设计（纯 JSON、id 稳定），但本期不实现落盘。
- HIL（第 5 项）：`needs_human` 在此只是一个 disposition 值；指派、通知、恢复执行的编排归 host/第 5 项，witan 不发明内部审批流。

## 非目标

- 任何进程执行、命令生成、沙箱、调度、自动重试/回滚（未来若做，是独立 opt-in 扩展，另行立项，且执行请求必须由 host 逐字给出并授权——永不从散文推断命令）。
- 对执行结果的独立核实（witan 不查证 host 的回执真伪）。
- CLI 载体、跨进程/跨机器传输、身份认证与签名。

## 验收标准

1. 对 mock 的 v1 已完成 job 与 v2 job 各建一张交接单：actions 与结果中的行动项逐字段相等；digest 按本 spec 的规范序列化可独立复算一致；同 job 二次 `create_handoff` 返回同一 `handoff_id`。
2. 对运行中/无结果 job 调 `create_handoff` → 报错且无记录产生。
3. disposition：四种值均可记录；同 action 多条时 status 显示到达序最新一条；未知 action_key → 报错；同 id 幂等/冲突两分支均有测试。
4. receipt：正常记录；相同 id 同载荷 → 幂等；相同 id 异载荷 → 拒绝且 store 逐字节不变；attempt_id 重复 → 拒绝；未知 handoff/action → 拒绝；回带错误 digest → 拒绝。
5. host-added 行动项：`add_host_action` 后 status 中 `host_added: true` 可见，且可正常收 disposition/receipt；合议行动项恒为 false。
6. 对账场景（一项 succeeded 附 evidence+verification、一项 deferred、一项无任何记录）：status 逐项反映，第三项 coverage 为 `unreported`，且输出中不出现断言其「未执行」的字段或文案。
7. MCP 端到端 smoke：`tools/list` 含 5 个新工具；经 stdio 完成 建单→处置→回执→对账 全链。
8. 零执行验证：`src/handoff/` 不 import `child_process`、不调用 provider（评审检查项，写入实现 PR 的自查清单）。
