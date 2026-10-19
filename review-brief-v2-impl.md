# Code Review 任务：witan 共识协议 v2 实现

## 背景
witan 是一个多模型合议工具。v2 共识协议的设计文档是 `docs/consensus-v2.md`（已定稿，含两轮评审修复），
实现分支是 `feature/consensus-v2`（已 push 到 origin）。v1 实现在 `src/deliberation/`，本次不动。

## 评审范围（都在 ~/workspace/witan）
- 设计文档：`docs/consensus-v2.md`（385 行，唯一真理来源）
- 新代码：`src/consensus/types.ts`、`src/consensus/host.ts`、`src/consensus/prompts.ts`、
  `src/consensus/embedding.ts`、`src/consensus/protocol.ts`（约 2500 行）
- 测试：`src/consensus.test.ts`
- 接线（加法，未改 v1 行为）：`src/cli.ts`（`--protocol v1|v2`）、`src/mcp/jobs.ts`（`protocol` 参数）、
  `src/config/types.ts`、`src/config/loader.ts`（`consensus_v2` 配置段）

## 评审重点（按优先级）
1. **协议保真度**：实现是否忠实于 `docs/consensus-v2.md`。特别检查两轮评审已锁定的规则：
   - 冻结 E 分母（quorum/分级计算的分母口径）
   - A=0 永不授予共识等级
   - M=1 时 host 组装最终包
   - 禁自投、等权投票、embedding 只提名、风险生命周期、名义+上界双预算
   - Phase 6 确认窗口 / 有界修订 / 完整重确认 / 终态校验
2. **实现者标注的两处判断**（在报告里明确说它们对不对、要不要改）：
   a. M=1 时无 decider 输出，host 从 ballot reasons 合成 dissent 项；M>1 时要求 decider 输出 dissent 数组并校验覆盖 required_dissent_ids（但 §5 的 decider 输出 schema 里没写 dissent 字段）。
   b. revote 预算用尽后出现新 blocker，文档未指定 block_reason/stop_reason，实现为 `blocked(validation_failed, …, stop_reason='round_cap')`。
3. **代码级问题**：正确性、边界条件、错误处理、类型安全。沿用之前的分级：
   - P1：必须修（ correctness / 安全 / 协议违反）
   - P2：建议修（健壮性、可维护性）
4. 不要纠结命名风格、注释语言等小问题；不要建议重构 v1。

## 输出要求
写到 `/home/hatch/workspace/witan/REVIEW-CONSENSUS-V2-IMPL.md`：
- 按 P1 / P2 分组编号（R-01、R-02…），每个问题给：文件:行号、问题描述、为什么是问题（引用文档章节）、具体修复建议。
- 最后给一段总体结论：是否达到了可合并进 `release/v0.3` 的质量（是/否 + 一句话理由）。

直接开始，不要问澄清问题。先读文档，再读代码。
