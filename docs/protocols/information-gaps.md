---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-24
applies_to: main
---

# Spec：信息缺口回执与补料闭环（information gaps）

> 背景：witan 被刻意设计成上下文盲——它对问题的了解只取决于 host 组装的简报。简报质量就是合议质量的天花板，而现有机制只能做到「结构化契约 + 形状校验 + 协议层显式暴露不足」，缺两样东西：信息量门槛与一等的「缺料回执」。本项补第二样：**参会模型觉得上下文不足时，把缺口结构化地指出来，host（或用户）按清单补料，再开一局**。
>
> 用户 2026-10-24 拍板方向：「如果参会模型觉得提供的上下文条件不足其实也可以指出来，让用户或者 host 去补充一轮」。

## 目标

1. 模型不再用猜测填补缺失信息：关键信息缺失时，合议输出一份结构化的缺口清单，而不是一个装作有把握的结论。
2. 缺口可执行：每条缺口写清「缺什么、为什么缺它结论不可信、到哪里找」，host 不用猜该补什么。
3. 闭环便宜：补料后重开一局即是完整闭环，不需要会中暂停、不需要新 MCP 工具。

## 范围

- v1：decider 结构化输出新增缺口字段；`DeliberationResult` 新增必填字段。
- v2：Phase 6 最终确认新增缺口字段；三个结果变体新增必填字段。
- 提示词：decider / Phase 6 提示词增加缺口段落。
- 文档：本 spec、指南、`/deliberate` 命令补充缺料闭环说明。

## 非目标

- **信息量门槛**：本项不设「材料太薄拒绝开会」的校验。缺口是事后回执，不是事前门禁（门槛需要另一套分量标准，另行立项）。
- **简报模板化**：context 分段模板（背景 / 目标 / 已知事实 / 待决点 / 评判标准）是 companion 选项，不进首批；缺口闭环不依赖它。
- **witan 自动取材**：witan 绝不自己去翻 host 的项目文件取材——隔离原则的直接推论。取材永远是 host（有工具）或用户（有答案）的事；witan 只出清单。
- **会中暂停续跑**：缺口在终态结果里回执、补料后重开一局（Phase 1）。同一 job 内「暂停 → 补料 → 续跑」是 Phase 2，需要第 4 项的断点机制，不在本 spec 首批里。
- **新 MCP 工具**：Phase 1 不需要。host 用现有 `deliberate` + `deliberation_status` 即可闭环。

## 复用调研（复用优先原则在本项的落地）

- **仓内 HIL（最直接的复用对象）**：HIL 的形状就是「结构化请求 → host 转交 → 回报闭环」（`create_human_assignment` / `close_human_assignment`）。缺口闭环复用这个**形状**，不复用其机制：缺口是咨询性回执，不需要 manifest 冻结、digest、逾期派生——它比委派轻得多，硬套 HIL 机制是过度设计。
- **LangGraph interrupt（已在第 4 项 spec 中调研）**：中断点向外部索取输入、再以输入恢复。缺口闭环是它的「终态版」：索取发生在终态之后、 fulfillment 发生在两次运行之间，因此不需要断点与恢复点——这正是 Phase 1 比 Phase 2 便宜的原因。
- **Agent 框架的澄清问题模式**：agent 返回结构化的信息请求、编排器满足后重调，是各家 agent  harness 的通用形状。本项把它收敛为 witan 的固定字段，而不是让模型在自由文本里随口问一句（自由文本的缺口不可执行、不可测试）。

## 设计

### 缺口结构

```ts
interface InformationGap {
  /** witan 在解析时按序分配的稳定 id（gap-1、gap-2…），用于 host 逐条对账。 */
  id: string;
  /** 缺失的信息，表述为一个问题（例：「该接口的 QPS 上限是多少？」）。 */
  question: string;
  /** 为什么缺了它结论不可信（例：「没有上限数字，容量方案无法在 A/B 间取舍」）。 */
  why_needed: string;
  /** 模型建议的取材方向（例：「仓库 docs/limits.md 或问接口负责人」），仅建议，host 自决。 */
  suggested_source?: string;
}
```

### 采集点（单一可信源）

- **v1**：decider 的结构化 JSON 新增可选字段 `information_gaps`（数组）与 `gaps_block_conclusion`（布尔）。summarizer / verifier 的输出里若提到缺失信息，decider 在提示词指引下负责汇总进最终清单——**decider 的清单是唯一可信源**，与「只有 decider 批准的行动项才生效」（R07）同一口径。
- **v2**：Phase 6 最终确认（confirmation 投票）新增同样的两个可选字段（与 v1 decider JSON 同一 schema 与提示词纪律）。前面阶段的缺口信号经现有 issues / 审计流进 Phase 6，由最终确认汇总——汇总规则：只取**最终轮**的投票（重确认后前轮票作废，缺口同理，两版不混用）；跨投票人取并集、按首次出现顺序编号、按去空白后的 question 去重；上限 10 条，超出丢弃并记 `parseErrors` 一笔；条目格式非法记 `parseErrors`、**投票本身照计**（与 v1 的隔离纪律一致：缺口是附加回执，不是票面本身）。flag 取跨投票人的或（任一投票人置 true ⇒ 结果 flag 为 true）。（切片 2 范围：authorize 输出不作为缺口源——确认投票已覆盖全部路径，authorize 只在 plurality 路径运行；后续如需可再加，不改结果形态。）
- 提示词纪律（与现有「不许编造」一致）：「若关键信息缺失，列出缺口而非猜测；缺口不成立时返回空数组，不要为凑数编缺口。」

### 解析纪律

- 字段缺失 = 空数组（不改变无缺口时的行为）。
- 条目格式非法（缺 question 或 why_needed / 非字符串 / 空字符串）⇒ 记入 `parseErrors` 并丢弃该条，**绝不因此判整个决策失败**（缺口是附加回执，不是决策本身）。question 与 why_needed 均为必填：缺口若不说明为什么需要，host 无法据此补料。
- 上限 10 条：超出部分丢弃并记 `parseErrors` 一笔——缺口超过 10 条说明简报本身太薄，清单再长也不可执行（此数值为首版约定，已按 10 条实现）。

### 结果字段与结论语义

- **v1**：`DeliberationResult` 新增**必填**字段 `informationGaps: InformationGap[]`（无缺口时为 `[]`）与 `gapsBlockConclusion: boolean`（无缺口时为 false；flag 必须随结果暴露，host 才能据此决定是否补料——实现期核对发现单字段不足以承载，故为两个字段）。命名约定：decider JSON 字段与缺口对象内字段均为 snake_case（`information_gaps` / `gaps_block_conclusion` / `why_needed` / `suggested_source`，与既有 decider JSON 的 `approved_actions` 一致）；结果顶层字段为 camelCase（与既有 `actionItems` / `parseErrors` 一致），两者不要混用。注意：v1 结果字段集由 exact-key 测试锁定（现为 15 字段），本项使其变为 17 字段，测试同步更新——字段「恒存在」而非「有时存在」，与 v2 `authorized` 字段的先例一致。
- **v2**：三个结果变体（completed / blocked / deadlock）各新增必填字段 `informationGaps` 与 `gapsBlockConclusion`（base 字段集 +2：completed 变体字段集由 26 变 28，blocked / deadlock 由 20 变 22——后两者不带可选的 `authorized` 字段（只有 completed 显式传入）；字段恒存在，Phase 6 之前终态的变体取 `[]` / false）。**不新增结果状态**：v2 结果是 status 判别的 union，加状态是侵入式变更；缺口以字段承载，状态词汇不动。确认票另有必填字段 `confirmation_votes`（未记票时为 `[]`），不改这段历史计数。
- **`gapsBlockConclusion` 的语义**：为 true 时，结论因缺料不可信。v1 此时 `actionItems` 强制为空，结论降为 `partial`（与 verification unknown 时清零同一保守方向：不可信的结论不许产出可执行动作）。为 false 且缺口非空时，结论成立、缺口仅为改进建议，host 自决是否补料。**v2 不新增 status**：union 没有 partial，completed 构造器仍强制非空行动项，所以 flag 为 true **不改 v2 的 status 枚举，也不清空 action_items**。v2 的诚实口径在计票：一张确认票同时 `accept` 且 `gaps_block_conclusion: true` 时按 abstain 计（仍算响应，不计 A），共识等级按计票后的 A 用既有规则下降。flag 与缺口仍随结果暴露，host 按 Phase 1 闭环决定是否补料重开。

**默认值重标定（切片 2 附带）**：Phase 6 确认提示词增加缺口字段后，3 人默认配置的最坏情况上界由 199371 升至 200541，超过旧默认 cap 200000（准入拦截、零调用；以上 3 人上界以议题「如何降低系统 P99 延迟？」测得，上界随议题长度变化）；故默认 `budget_cap_tokens` 由 200000 调至 205000（+2.5%；启发式约束，用户可在 `consensus_v2` 配置中覆盖）。实测：4 人默认配置在改动前上界已达 252840（旧 cap 下同样拦截），属既有标定问题，不由本片扩大范围。说明：评审指出，压缩既有确认提示词语义载体也可塞进旧 cap；权衡后仍选小幅重标定——确认提示词是核心投票路径上经多轮评审的措辞，压缩它有模型行为回归风险（mock 测试无法捕捉），而 +2.5% 只是启发式准入约束的松动、用户可覆盖。故重标定是明确的策略选择，而非唯一可行路径。
- 字段恒存在于终态 job 记录中（随现有终态落盘），host 事后可审计「这场会报过哪些缺」。

### Host 闭环（Phase 1，推荐）

1. host 读结果：`gapsBlockConclusion` 为 true ⇒ 进入补料。
2. host 按清单取材（项目内检索、查文档）或问用户（缺口 question 可直接转问）。
3. host 用 enriched 简报重新 `deliberate`：原 question + 补料内容 + 前次缺口清单附注（使新一局知道上次缺过什么）；新 job、新 job id。原 job 的缺口随原 job 记录留档，形成可审计的补料链。
4. 新一局的 `informationGaps` 为空 ⇒ 闭环完成；仍有缺口 ⇒ 循环（host 自决循环次数上限，不由 witan 强制）。

### Phase 2（后续，可选）

同一 job 内「终态前暂停 → host 补料 → 续跑」：需要第 4 项的断点机制（断点 + 缺口请求 + 补料后同一 job 续跑）。本 spec 只定 Phase 1；Phase 2 待第 4 项落地后再立项。

## 切片（实现顺序，每片独立 PR + astra 评审）

1. **v1**：decider 提示词 + 解析（`information_gaps` / `gaps_block_conclusion`）+ 结果字段（15→17）+ `gaps_block_conclusion` 时 actionItems 清零 + 测试（mock decider 输出缺口 / 格式非法 / 上限）。（已完成，PR #41）
2. **v2**：Phase 6 确认提示词 + 投票人缺口解析与汇总 + 三变体字段（26→28）+ 测试。（已完成，PR #42；blocked/deadlock 为 20→22，见结果字段节）
3. **文档与收尾**：本 spec 状态改 implemented、指南、`/deliberate` 命令补充缺料闭环说明、host 闭环演示（gap job → 补料 → 新 job completed 且 gaps 为空）。（已完成，本 PR：指南见 `docs/guides/information-gaps.md`，演示见 `src/deliberation/gaps.test.ts` 的 host 闭环用例）

## 验收标准

1. mock decider 输出 2 条缺口且 `gaps_block_conclusion` 为 true ⇒ 结果含结构化缺口（id 稳定、字段齐全）、`actionItems` 为空。
2. mock decider 输出缺口且 flag 为 false ⇒ 结论与行动项照常，缺口仅作建议字段。
3. 缺口格式非法 ⇒ 该条丢弃并记 `parseErrors`，决策本身不受影响；超过 10 条 ⇒ 截断并记一笔。
4. 无缺口时 `informationGaps` 为 `[]`，既有行为与测试全绿（exact-key 测试按新字段数更新）。
5. host 闭环演示：gap job → 补料 → 新 job completed 且新结果 gaps 为空；原 job 的缺口记录可查。

## 已决策记录（用户 2026-10-24 拍板）

- [x] Phase 1（终态回执 + 重开一局）先行，Phase 2（会中续跑）延后——Phase 2 待第 4 项断点机制落地后再立项。
- [x] 缺口上限 10 条（首版约定，已实现）。
- [x] 简报模板化另立项，不在本批。
