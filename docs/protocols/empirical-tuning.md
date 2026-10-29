---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-10-25
applies_to: main
---

# 实测调优（ROADMAP 第 8 项）

## 目标

用真实运行数据回答一个问题：v1 的轮数（`max_rounds`）与思考强度
（`reasoning_effort`）如何影响讨论效果与 token 消耗，并据此产出**建议**
默认参数。只产出建议，不改任何现有默认值；改默认值需另行走兼容性决策
（ROADMAP 第 8 项原文）。

已定决策（本 spec 不重开）：item 7 已落地思考强度运行时编码
（`docs/protocols/reasoning-effort-runtime.md`），本项只测它、不改它；
v1 现有默认值（轮数、档位）保持不变；调优结论以报告形式交付，不以
代码默认值形式落地。

## 现状（不在本 spec 重做）

- v1 结果（`src/deliberation/output.ts` `DeliberationResult`）已携带调优
  需要的大部分信号：`status`、`stages[]`、`rounds[]`（每轮每人 ok/text/
  error）、`summaryStatus`、`verification`、`decision`、`actionItems[]`、
  `parseErrors[]`、`callsMade`、`startedAt`/`finishedAt`（可算墙钟时间）。
- 调度器计数：`scheduler.callsMade` 即结果 `callsMade`，是已验证的
  分发计数（断点续跑切片 3 的预算链路测试覆盖）。
- v2 计量（`src/consensus/metering.ts`）：`estimateTokens = ceil(chars/4)`、
  `OUTPUT_CAPS`、预算准入——属 v2 机器，本项不挪用其预算语义，只复用
  `estimateTokens` 这一估算函数（见“token 口径”）。
- 缺口：v1 没有逐调用 token 计量（L1：字符估算不是账单硬上界）；
  没有任务集、没有效果度量、没有“轮数×档位”对照运行器。

## 范围

1. 任务集（task corpus）：带标准答案的任务 JSON 格式 + 随仓库附带
   的初始任务集；每任务含“必须命中”的关键事实清单（checker 用）。
2. 运行器（runner）：对同一任务集跑“轮数 × 思考强度”网格，固定
   其余配置（roster、角色、模型），每次运行产出原始结果 + 指标。
3. 指标：效果（标准答案命中率 + 稳健性信号）与成本（分发次数、
   估算 token、墙钟时间），见“指标定义”。
4. 报告：人类可读 Markdown + 机器可读 JSON，含配置快照（witan
   版本、任务集版本、网格、roster、模型、档位、时间戳）与建议段落；
   建议段落只写建议，不改默认值。
5. CLI 入口：`witan tune`（读任务集 + 网格配置，写报告）。
6. 指南：`docs/guides/empirical-tuning.md`（怎么跑、怎么读报告、
   怎么加任务）。

## 非目标

- 不改 v1/v2 的任何默认值、协议阶段、输出结构。
- 不做逐 attempt 精确 token 计量（L1 延期项）；不接 provider 的
  真实 usage 回传（那是独立的 provider 层工作，本项只在报告里标注
  口径，见“token 口径”）。
- 不用 LLM 做裁判（judge 与被测模型同源、循环论证且成本高）；
  效果度量只用确定性 checker + 稳健性信号。
- 不做 roster 规模、v2 参数、提示词本身的调优（网格只含轮数与
  档位；其余维度另立项）。
- 不承诺“最优”默认值：报告只给“在该任务集上观测到的”关系与建议，
  适用范围写明，不外推到任务集之外。

## 复用调查（动手前结论）

- witan 内部复用：v1 结果结构、调度器计数、`estimateTokens`、
  引擎的 `createProvider` 注入点（测试与真实运行同一入口，与
  现有测试模式一致）。不新增计量基础设施。
- 外部评测框架：通用模式（任务集 + checker + 网格运行 + 报告）
  与本项一致，但现有框架多为 Python / 假定 OpenAI API，与 witan
  的 TS 引擎 + 多 transport 模型不匹配；直接引入会带来新依赖与
  适配层，收益低于自研薄 harness。故本项自研 harness，只复用
  上述 witan 内部件，不引入新运行时依赖。

## 设计

### 1. 任务集格式

任务 JSON（数组），每任务：

```json
{
  "id": "arith-001",
  "topic": "……（发给 v1 的研讨话题）",
  "mustContain": ["42", "……关键事实……"],
  "mustNotContain": ["……已知的错误答案……"],
  "notes": "出题意图（人工可读，不进入 checker）"
}
```

- `topic` 即 v1 的输入话题；checker 只看 decider 的最终结论文本
  （`decision` + `actionItems` 拼接，见 §3），不看中间轮次——调优
  关心的是交付结果，不是过程。
- 匹配规则：归一化后子串匹配（大小写折叠、删除全部空白）；`mustContain`
  全命中判对，`mustNotContain` 任一命中判错；其余判错。规则确定、
  可复现，不依赖模型裁判。
- anti-fact 准则：`mustNotContain` 只用于“正确结论绝不会陈述的
  短语”，禁止裸 token（邻数、错误选项）——正确结论常在推导中
  提及邻数或排除错误选项，子串否决无法区分“错误结论”与“正确
  论证”，会把解释更充分的回答静默判错（round 1 P1）。裸 token
  的区分作用本就多余：答错即 miss `mustContain`。
- 初始任务集：小而精（约 10–15 题），覆盖事实问答、算术/逻辑、
  代码走查（已知 bug）三类；每题答案须有区分度（轮数/档位变化
  能改变结果），避免全对或全错的无效题。任务集有版本号，报告
  里记录。

### 2. 运行器

- 入口：`runTuningGrid({ tasks, grid, baseConfig, createProvider })`，
  grid 为 `{ maxRounds: number[], efforts: (string | undefined)[] }`。
- 每次运行 = 一次 `deliberate()`（v1），`max_rounds` 与
  `reasoning_effort` 按网格取值，其余配置固定；`createProvider`
  注入点与引擎现有选项一致（mock 用于测试，真实 transport 用于
  实测）。
- 运行间隔离：每次运行独立调度器（200 次调用预算按格重置）与
  provider 实例。CLI 真实运行注入的 `QuotaLedger` 跨格共享，与
  deliberate / MCP 同一本账。库级调用未注入 ledger 时，每格自建
  内存账，不共享。单任务的普通失败（异常，或不是日配额挡死的
  blocked）记为该格点的一次失败，不中断整网。日配额把某一格整轮
  挡死之后，尚未开始的任务记为 blocked，不再调用模型。
- 可复现性：报告记录 witan 版本（package.json）、任务集版本、
  网格、roster、模型、档位、时间戳；mock 运行确定，真实运行
  不承诺逐字复现，只承诺指标口径一致。

### 3. 指标定义

效果（每格点 = 任务集上的均值）：

- `accuracy`：checker 判对的任务占比（主指标）。
- 稳健性信号（辅助，不替代 accuracy）：`verificationPassed` 率
  （verification.status 为 passed 的占比）、`parseErrorRate`
  （含 parseErrors 的运行占比）、`blockedRate`、`actionItemsEmptyRate`。

成本（每格点 = 任务集上的均值与总和）：

- `callsMade`：调度器分发次数（已验证的硬计数）。
- `estimatedTokens`：见“token 口径”。
- `wallMs`：`finishedAt - startedAt`。

### 4. token 口径（诚实标注，L1 不回避）

- v1 无逐调用 usage：运行器以 metering wrapper 包住每个 provider
  实例，记录每次真实 `chat()` 调用的 messages + systemPrompt +
  响应文本，`estimatedTokens` = 对这些实际调用求 `estimateTokens`
  之和。配额耗尽而未发出的调用不进入统计（从未到达 provider）。
  该设计优于“从结果重建 prompt”：不依赖模板复现，不遗漏任何
  实际调用，且与引擎的调用路径完全一致。
- 报告首页必须标注：该数为字符估算（chars/4），不是账单口径；
  跨 provider/模型比较时只看相对关系，不看绝对值。
- provider 真实 usage 回传（codex-cli --json、OpenAI usage、
  Gemini usageMetadata）是独立后续工作；本项不做，但报告格式
  预留 `usageSource: 'estimate'` 字段，未来可扩展为 `'provider'`。

### 5. 报告格式

- Markdown：每格点一行（轮数、档位、accuracy、稳健性信号、
  callsMade、estimatedTokens、wallMs）+ 建议段落（例如“轮数 2
  达到轮数 4 的 X% accuracy，成本为 Y%”这类观测陈述，不写
  “应改为默认值”）。
- JSON：同一数据的机器可读版 + 完整配置快照 + 每任务原始
  判定（对/错、命中清单），供后续分析复用。
- 建议段落的红线：只陈述观测与建议；任何“改默认值”的表述都
  必须标注“需另行兼容性决策”，不得写成已决定的变更。

### 6. CLI

- `witan tune --tasks <file> --grid <file> --out <dir>`：读任务集与
  网格配置，跑网格，写 `report.md` + `report.json`。
- 网格配置文件格式与运行器 grid 入参一致（JSON）。
- 真实模型运行前打印成本提示：预计分发次数上限（格点数 ×
  任务数 × 单运行调用上界），用户确认后执行（CLI 交互确认，
  非静默烧额度）。

## 验收标准

1. spec 本文件状态 draft →（评审后）implemented；ROADMAP 第 8 项
   标注切片进展（不划掉未完成项）。
2. harness 在 mock transport 上全网格可跑，指标计算有单元测试
   （checker 边界：大小写/空白折叠、mustNotContain 否决、空命中
   清单行为），报告 MD/JSON 内容与快照字段有测试。
3. 真实模型试点：至少 1 个真实 transport 上跑通最小网格（2 任务 ×
   2 格点），报告口径与 mock 一致；试点数据写入指南示例，不夸大。
4. 全套门禁绿（tests、test:types、build、check-dist）；PR 经 astra
   评审至可合并结论。
5. 不改任何默认值：全仓库 grep 验证（默认值相关常量与配置快照
   测试）——本项 PR 的 diff 不含默认值变更。

## 切片计划

- 切片 1（本 PR 序列首个）：spec + harness 核心（任务集格式与
  checker、运行器、指标、报告生成）+ 单元测试 + 指南骨架；
  CLI 接线若体积可控则同片，否则拆切片 2。
- 切片 2：`witan tune` CLI + 真实模型试点 + 指南补齐。
- 切片 3（视试点结果）：初始任务集扩充与第一份建议报告
  （仍只建议，不改默认值）。
