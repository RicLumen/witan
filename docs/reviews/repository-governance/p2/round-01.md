---
type: review
status: completed
owner: Codex
last_verified_at: 2026-10-19
applies_to: d6f552b..560ea3a, P2 documentation only
---

# P2 文档与状态治理：首轮复核

基线：`d6f552bb71c974dca31b50afe6ac28fbd618230f`。目标提交：`560ea3a9a07d056cecfb10f93f3e4eadf7ee3797`。范围：P2 的 18 个 Markdown 文件、对应源码、原始评审与 Git 历史。

本轮 Codex 重新读取任务书、文档、源码和历史 blob，另写检查脚本并重跑质量门；没有启动额外模型/代理，不冒称另一模型的审查。除归档报告和添加导航外，没有修正待审内容，也没有修改源码、依赖或原始历史报告。

**结论：未发现 P1；发现 1 项 P2 文档问题。建议先统一实际受支持的 Node.js 前置版本，再合并 P2。** 测试通过不消除这项文档与锁定依赖的兼容性差异。

## GOV-P2-R01 · P2：开发前置版本“Node.js ≥20”包含依赖不支持的版本

位置：[quickstart.md](../../../guides/quickstart.md) 第 13 行；同一说法还出现在 [README](../../../../README.md) 第 25 行、[CONTRIBUTING](../../../../CONTRIBUTING.md) 第 63 行、[testing.md](../../../development/testing.md) 第 11 行。

快速开始把 Node.js ≥20 写为安装、构建和完整回归的前置条件，但 [package-lock.json](../../../../package-lock.json) 中锁定的开发工具要求更窄：

| 锁定依赖 | engines.node |
| --- | --- |
| Vite 7.3.1（第 621 行） | `^20.19.0 || >=22.12.0` |
| Vitest 4.0.18（第 708 行） | `^20.0.0 || ^22.0.0 || >=24.0.0` |

例如 Node 20.18 或 22.0 满足新文档的“≥20”，却不满足 Vite 的引擎要求；Node 21/23 也不在 Vitest 声明的范围内。读者即使已有依赖、绕开已知锁文件缺项，也仍可能按文档选择不受工具链支持的版本；严格 engines 检查还会直接拒绝安装。这是独立于既有 npm ci 锁文件缺项的前置条件错误。

修正建议：四份活动文档统一推荐本轮实际验证的 Node 24 LTS，或明确写出开发工具链的交集 `^20.19.0 || ^22.12.0 || >=24.0.0`。若要保留 CLI 运行时最低版本说明，将它与完整开发/测试工具链要求分开；本次修正文档即可，不需要在 P2 升级依赖或改 lockfile。

证据边界：此发现由锁定依赖的 engines 声明直接确认。本轮只在 Node 24.19.0 上重跑检查，没有安装旧 Node，也没有把静态兼容性差异描述成已实跑旧版本的崩溃。

## 重跑与完整性检查

| 检查 | 本轮结果 |
| --- | --- |
| npm test -- --maxWorkers=2 | 11 个文件、255 项通过，退出码 0 |
| ./node_modules/.bin/tsc --noEmit | 通过，退出码 0 |
| npm run build | 通过，退出码 0 |
| git diff --exit-code -- dist | 通过，dist 无变化 |
| git diff d6f552b..560ea3a --check | 通过 |
| Quickstart 的 mock 段落 | 重新执行并断言 partial、5 次调用、明确 parseErrors、空 actionItems |
| 目标提交的活动本地链接 | 351 处目标有效，0 处断链，0 处活动绝对路径链接 |
| 历史失效链接 | 原有 136 处及恢复报告中的 44 处分别保留，不计为新活动断链 |
| 非文档范围 | src、dist、包声明/锁、commands、scripts、CI、隐藏测试和 .gitignore 与基线一致 |
| 历史完整性 | 原有 15 份报告/briefs 和 E2E 原文不变；v2 Spec §1 起正文不变；恢复报告与 4e93e4a 的原 blob 一致 |
| 历史 Tag | 四个本地 Tag 对象与 origin 一致 |

问题台账的 71 个 ID 无重复，统计为 verified 50、fixed-unverified 13、deferred 7、needs-verification 1。逐一对照标为 verified 的 v2 实现行，其引用的最近 R2/R3/R4 原报告均确实写明对应问题通过；没有用 R4 的四项通过代替全部问题验收。设计第二轮恢复来源与问题归属有明确记录。

这不是对全部 71 个问题重新执行历史临时探针，更不是真实模型 E2E；既有 npm ci 阻塞、v2 未关闭限制、旧脚本路径和版本显示偏差仍按原范围保留。本轮发现只归属 `GOV-P2-R01`，不改写历史 71 项的 ID 或状态统计。

## 交付边界

本轮只归档复核结论并添加导航。待审的 560ea3a 保留，GOV-P2-R01 尚未修复；没有推送或合并，也没有实施 P3/P4。日志、重新编写的检查脚本和结构化结果保存在当前工作区的独立复核输出目录。
