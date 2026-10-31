---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b, Protocol v1
---

# Protocol v1：辩论与决策

本页按当前[协议实现](../../src/deliberation/protocol.ts)和[输出类型/解析器](../../src/deliberation/output.ts)整理行为。v1 与 [Protocol v2](consensus-v2.md) 都继续维护；产品版本和协议版本是两套编号。

## 输入与阶段

输入为非空 `topic`、`WitanConfig` 和可选调用配置。配置必须包含有效参与者、角色与 1..10 的轮数；直接内核入口也先校验。可用性解析只接纳无工具 Provider。

1. **首轮盲答**：各 deliberator 只读取题目与本次提示。
2. **后续交叉质疑**：每次重建请求，只加入上一轮的成功回答，包括接收者自己的上一轮回答（标明是自己的，用来对照改变了什么）以及其他人的回答。更早轮次不进入。轮间等待当前轮全部调用返回。省略 `max_rounds` 时默认 2 轮；显式配置与 CLI `--rounds` 仍覆盖，范围 1..10。
3. **总结**：summarizer 提出候选行动，并校验结构。
4. **核验**：verifier 输出结构化状态、issues 与可选修正总结。
5. **决策**：decider 读取辩论、总结和完整核验信息，输出最终批准行动。

交叉质疑使用整场固定的匿名标签（观点A/B/…）。同一参与者在各轮、各接收方，以及总结、核验、决策看到的辩论稿里，都是同一个标签。标签在开局洗牌一次，写入断点，续跑不重洗。模型在运行中看不到真实 id；结果字段 `participantLabels`（id → 标签）只给 host。正文风格仍可能透露身份，不能宣称强匿名。没有这份映射的旧断点，续跑时为剩余的模型可见文本重新分配标签。

## 降级与状态

| 情况 | 当前行为 |
| --- | --- |
| 没有可用 deliberator，或 decider 不可用 | 生成前返回 `blocked`，无批准行动 |
| summarizer 不可用 | decider 兼任，阶段中明确标记 fallback |
| verifier 不可用 | 标记 `skipped`，不伪造核验通过 |
| 单次生成失败 | 保留错误，其他调用继续；一轮至少要有一个成功非空回答 |
| 一轮全部失败 | 返回 `blocked`，保留已发生的轮次 |
| 后处理失败、跳过或解析错误 | 整体 `partial`；不能只凭进程退出码判断结果成功 |
| 所有阶段与结构检查正常 | `completed`，不代表模型观点已经由外部事实证明 |

核验结论为 `failed` 也不直接抹掉全部结果；Host 应同时阅读 `verification`、`decision`、`stages` 和行动清单。`completed` 不要求存在非空行动，不等同于 v2 的“非空最终包获得共识”。

## 输出与行动交接

原生 v1 JSON 主要字段：`topic`、`status`、`stages`、`participants`、`participantLabels`、`degraded`、`rounds`、`summaryMarkdown`、`summaryStatus`、`verification`、`decision`、`actionItems`、`parseErrors`、`callsMade` 与起止时间。轮次记录仍用真实 participant id，供 host 对照 `participantLabels`。

`actionItems` 只来自 decider 批准清单，行动结构为 `id/title/detail/owner/verification`，`owner` 为 `executor` 或 `user`。decider 自身解析失败、核验为 `unknown`、或 `gapsBlockConclusion` 为 true 时清空交接行动。summarizer 的格式失败留在 `parseErrors` 里，并把总结阶段标成 partial，但不因此清掉 decider 已经解析成功的行动。决策请求始终包含核验 issues，不能用 corrected_summary 替代问题列表。行动交接字段本身不会执行代码。

MCP 对 v1 做[外层封装](../guides/mcp-integration.md)，字段名为 `action_items` 等；它不是原生 CLI JSON。v2 的 `action_items`、dissent 和状态结构也不同，不能把 v1 `partial` 直接转换为 v2 已确认成功。

## 配额与验证边界

v1 通过共享调度模块对实际生成请求尝试计数，失败尝试和重试也占用预算；预检模型列表不计生成次数。同账户别名需指定 `quota_group`。直接 CLI 与 MCP 把调用记入同一本持久 `quota.json`（见[配置指南](../guides/configuration.md)）。

验证入口：[基础协议测试](../../src/witan.test.ts)、[隐藏复核回归](../../.review-slice12-r2.test.ts)、[严格输出测试](../../src/deliberation/output-r2.test.ts)、[调度测试](../../src/deliberation/scheduler-r2.test.ts)。逐问题证据和有限支持范围见[评审台账](../reviews/status.md)。
