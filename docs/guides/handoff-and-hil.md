---
type: guide
status: implemented
owner: RicLumen
last_verified_at: 2026-10-23
applies_to: release/v0.5
---

# 交接、回执与人工委派（HIL）使用说明

面向 host 集成方：合议结束后，行动项的执行结果如何回账对账；当某个行动 host 自己
做不了、必须由人去办时，如何建成人工委派并把人读清单转交出去。协议细节见
`docs/protocols/handoff-receipts.md`（v0.4）与 `docs/protocols/hil-handoff.md`（v0.5）。

## 红线（先读）

- **witan 永不执行任何东西。** 全部工具只做记账：冻结快照、记录 host 的处置与
  回执、给出对账投影。witan 不联系任何人、不发送清单、不催办。
- **没有回执 ≠ 没有执行。** 对账里的 `unreported` 只表示 host 尚未报告。
- **回执与确认都是 host 的声明，不是 witan 的核实或背书。** witan 不验证执行者
  身份；`executor_label` 只是自报标识。

## 交接与回执（五个工具）

1. `create_handoff { job_id }`：为一份已完成的合议结果建交接单。快照按内容摘要
   （digest）冻结，之后对该 job 的一切报告都对着这份冻结内容对账。一 job 一单，
   重复调用返回同一单。
2. `add_host_action`：把 host 自己追加的行动挂到单上（标记 `host_added`，不进
   合议包摘要，与合议行动可区分）。
3. `report_disposition`：记录 host 对某个行动的处置：`accepted | declined |
   deferred | needs_human`。追加式记录，最新一条为当前处置。
4. `report_receipt`：行动的一次执行尝试结束时报一条回执（`succeeded | failed |
   partial | unknown`），一次尝试一条，可带证据引用与 host 自述的核查方式。
   同一 `receipt_id` 同载荷重试是幂等的；同 id 异载荷会被拒绝。
5. `handoff_status`：返回整单记录与对账投影（每行动的当前处置、最近结果、计数）。

## 人工委派 HIL（两个新工具）

适用场景：行动要在没有 API 的系统里操作、要动实体设备、需要人到场、需要人的
账号权限或签字——host 处置为 `needs_human` 之后，用委派把这次人工执行安排结构化。

### 建委派

`create_human_assignment` 必填：`handoff_id`、`assignment_id`、`action_key`、
`created_by`、`at`、`instructions`（人话说明）、`risk_notes`（必填数组，见风险三态）。
可选：`executor_label`、`context`、`environment`、`expected_result`、
`stop_conditions[]`、`confirmation_requirements[]`、`due_at`（带时区）、
`supersedes`。

返回存储记录，内含 witan 渲染的 **manifest 文本**（Markdown）：冻结内容的人读
清单——任务说明、停止条件、风险逐项、确认清单、回报模板、授权声明都在里面。
host 通过**自己的渠道**（邮件、IM、工单）把清单转交给人；清单生成不等于送达。

约束：

- **一行动一开放委派**：同一行动同时最多一份未关闭委派。范围要变：先关旧单，
  再建新单并用 `supersedes` 指向旧单，不要指望改原文——委派内容自创建起冻结。
- **风险三态**：`risk_notes` 每项带来源（`deliberation` 合议提出 / `host` host
  标注 / `unassessed` 未评估）。确实没有已知风险就传空数组，含义是「host 未标注
  风险」，清单上会这样写明——永远不会渲染成「低风险」。合议里的风险引用
  （`risk_refs`）建单前先由 host 展开成人话 `detail`。
- **摘要**：返回的 `manifest_digest` 由提交内容唯一决定，可供人对照清单是否被改动；
  它不是授权证明。

### 人的结果如何回账

人做完后把结果告诉 host（清单里有回报模板：做了什么 / 没做什么 / 结果是否确定 /
证据引用），host 仍用 `report_receipt` 回账，另加两个可选字段：

- `assignment_id`：把这条回执关联到委派（须与回执是同一行动）。
- `human_source`：`{ via: 'human_feedback' | 'host_observation', executor_label?,
  confirmations_completed?, note? }`——信息来源是人反馈还是 host 亲见。
  `confirmations_completed` 省略表示未知，`false` 表示未做执行前确认就执行了：
  照常入账并在投影里标明，**不会因此被拒收**。`human_source` 必须与
  `assignment_id` 一起给，无锚点的归因不入账。

委派已关闭后才到的迟报，照常记在原委派名下（不会串到替代委派）。

### 关单

`close_human_assignment { handoff_id, assignment_id, closure_id, by, at, reason }`，
`reason ∈ completed | withdrawn | superseded | abandoned`。关单只表达 host 的
管理决定，**不声称执行成败**——成败只看回执。返回该委派更新后的状态视图。

### 查看

`handoff_status` 的响应里：`assignments` 给出每份委派的记录（不含清单正文）与
派生投影——`status`（open/closed）、`closure`、`overdue`（过了 `due_at` 且仍开放
时为真，查询时派生）、关联回执列表；`rollup.counts` 含 `assignments /
open_assignments / overdue_assignments`。要取清单原文时传
`include_manifests: true`，返回的永远是建单时存储的原文，绝不重新渲染。

## 常见拒绝与原因

- `action already has an open assignment`：先关掉现有委派再建新单。
- `human_source requires assignment_id`：来源归因必须挂在委派上。
- `belongs to a different action`：回执关联的委派与回执不是同一个行动。
- 同 id 异载荷（委派/关单/回执/处置）：id 是幂等键，内容改了必须换 id。
- `due_at` 不带时区、未知字段、拿 `null` 当缺省：严格 schema 一律拒绝。
