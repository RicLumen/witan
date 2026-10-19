# Witan 文档导航

本索引导航仓库现有文档与实现。产品规划见 [ROADMAP](../ROADMAP.md)，历史评审结论与当前验证结果分别查阅对应记录。

## 从哪里开始

| 要了解的内容 | 当前入口 |
| --- | --- |
| 项目定位与能力介绍 | [项目 README](../README.md) |
| 架构与模块边界 | [v1 实现](../src/deliberation/)、[v2 实现](../src/consensus/)、[MCP](../src/mcp/)、[Provider](../src/providers/)；独立架构总览待 P2 补齐 |
| 协议契约 | [v2 六阶段共识规范](protocols/consensus-v2.md)；v1 当前通过[协议实现](../src/deliberation/protocol.ts)与[回归测试](../src/witan.test.ts)定位行为，独立规范待 P2 补齐 |
| 安装、开发与使用指南 | [CONTRIBUTING](../CONTRIBUTING.md)、[Host `/deliberate` 命令](../commands/deliberate.md)；配置与 MCP 独立指南待 P2 补齐 |
| 评审与历史证据 | [评审索引及旧文件映射](reviews/README.md) |
| 验证记录与结果效力 | [验证索引](../validation/README.md) |

## 协议选择

- 直接 CLI `witan deliberate` 未传 `--protocol` 时默认 **v1**，见 [CLI 入口](../src/cli.ts)。
- MCP `deliberate` 未传 `protocol` 时默认 **v1**，见 [MCP 参数处理](../src/mcp/jobs.ts)。
- Host [`/deliberate` 命令](../commands/deliberate.md)默认选择 **v2**，并显式传给 CLI。

这三处默认值沿用当前实现；本次目录迁移没有统一或更改默认协议。协议 v1/v2 与产品版本、评审轮次分别命名。

## 规范迁移与后续范围

原 `docs/consensus-v2.md` 已迁入 [protocols/consensus-v2.md](protocols/consensus-v2.md)。其标题状态与设计修订叙述沿用原规范，不能据此认定当前实现已逐项验收。原规范开头的“第二轮复核”叙述与被引用的实现复核统计存在不一致，设计与实现评审应按[评审索引](reviews/README.md)分别阅读，状态核对留待 P2。

本次为 P0/P1 的基线、归档与导航整理。架构总览、独立 v1 规范、完整指南、逐问题状态表和 README 内容重写属于 P2；CI、发布元数据与源码模块化也不在本次范围内。
