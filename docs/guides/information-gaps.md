# 信息缺口回执与补料闭环

witan 被刻意设计成上下文盲：它对问题的了解只取决于 host 组装的简报。简报缺了关键信息时，参会模型不会用猜测填补——它们会把缺口结构化地指出来，host 按清单补料、再开一局。这就是缺口闭环（Phase 1；会中暂停续跑是 Phase 2，依赖第 4 项的断点机制，不在本指南范围）。

规范见 `../protocols/information-gaps.md`。

## 缺口长什么样

```ts
interface InformationGap {
  id: string;               // witan 在解析时按序分配（gap-1、gap-2…），用于逐条对账
  question: string;         // 缺失的信息，表述为一个问题
  why_needed: string;       // 为什么缺了它结论不可信（必填；缺了这条，缺口本身会被丢弃）
  suggested_source?: string; // 模型建议的取材方向，仅建议，host 自决
}
```

采集点（单一可信源，自由文本里随口提的不算）：

- **v1**：decider 的结构化 JSON（`information_gaps` / `gaps_block_conclusion`）。
- **v2**：Phase 6 最终确认投票（每位投票人可报缺口；host 汇总最终轮：跨投票人并集、首次出现顺序编号、按 question 去重、上限 10 条；authorize 输出不是缺口源）。

解析纪律：字段缺失 = 无缺口；条目格式非法（缺 question 或 why_needed、非字符串、空字符串）⇒ 丢弃该条并记 `parseErrors`，**绝不因此判决策/投票失败**——缺口是附加回执，不是决策本身。

## 结果字段与 flag 语义

v1 与 v2 的终态结果都恒带两个必填字段：

| 字段 | v1 | v2 |
| --- | --- | --- |
| `informationGaps: InformationGap[]` | 有缺口时列出，无缺口为 `[]` | 同左 |
| `gapsBlockConclusion: boolean` | true ⇒ 结论降为 `partial`，`actionItems` 强制为空 | true ⇒ **不改** status 枚举，也**不清空** `action_items`。同时 accept 的那张确认票按弃权计，共识等级可以因此下降 |

v2 不新增 status：union 没有 partial，completed 仍要求非空行动项，所以 flag 不改 status、也不清空行动项。一张确认票同时 accept 且 flag 为 true 时，按弃权计票，等级按既有规则下降。flag 与缺口随结果暴露，**由 host 决定是否补料**。v1 的 partial + 清空是同一保守方向在 v1 结果形态下的表达。两种形态下 host 的闭环动作是一样的：flag 为 true 就不要直接执行结论。

## Host 闭环（推荐流程）

1. **读结果**：`gapsBlockConclusion` 为 true ⇒ 进入补料（为 false 但缺口非空时，结论成立、缺口仅为改进建议，host 自决是否补料）。字段位置：MCP 侧在结果顶层读 `information_gaps` / `gaps_block_conclusion`（v1、v2 同名；v2 的完整原生结果仍在 `v2_result` 内）。CLI 的人话输出和 `--report` Markdown 也会打印缺口、`gapsBlockConclusion`，以及 v1 的核验 issues、v2 的未关闭 major/blocker 风险、异议和确认票计数与理由。完整 JSON 仍用 `witan deliberate --output <路径>`。
2. **按清单取材**：项目内检索、查文档，或直接把缺口的 `question` 转问用户。
3. **重开一局**：用 enriched 简报重新 `deliberate`——原 question + 补料内容 + 前次缺口清单附注（使新一局知道上次缺过什么）。新 job、新 job id；原 job 的缺口随原 job 记录留档，形成可审计的补料链。
4. **判闭环**：新一局的 `informationGaps` 为空 ⇒ 闭环完成；仍有缺口 ⇒ 循环（host 自决循环次数上限，不由 witan 强制）。

注意：补料后**必须重开一局**，而不是复用原结果——原结论在缺料下已不可信，补料不能事后洗白它。

## 演示

`src/deliberation/gaps.test.ts` 的「host 闭环演示」用例跑通了完整链条（v1，mock 模型）：

- 第一局：decider 报 2 条缺口（QPS 上限、预算）且 flag 为 true ⇒ `partial`、行动项为空；
- 对照：同一简报重跑一局，缺口依旧 ⇒ 证明闭环靠的是补料，不是换运气；
- 补料局：简报补上 QPS 上限与预算后重跑 ⇒ `completed`、行动项恢复、缺口为空。

## 非目标

- **信息量门槛**：本项不设「材料太薄拒绝开会」的校验。缺口是事后回执，不是事前门禁。
- **witan 自取材料**：witan 永远不自己去项目里翻材料（隔离原则）；取材是 host 的活。
- **简报模板化**：另立项，不在本批。
