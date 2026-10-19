# Witan 文档导航

[项目首页](../README.md)说明产品定位和最小入口；[ROADMAP](../ROADMAP.md)说明已知限制与未来安排。文档以 main d6f552b 的源码和保留的评审证据核对，2026-10-19 更新。

## 架构、协议与使用

| 分类 | 文档 |
| --- | --- |
| 架构 | [系统边界与数据流](architecture/overview.md)、[组件与实现入口](architecture/components.md) |
| 协议 | [Protocol v1](protocols/deliberation-v1.md)、[Protocol v2](protocols/consensus-v2.md) |
| 使用指南 | [快速开始](guides/quickstart.md)、[配置与配额](guides/configuration.md)、[Provider 支持](guides/providers.md)、[MCP 集成](guides/mcp-integration.md) |
| Host 集成材料 | [手动 /deliberate 命令](../commands/deliberate.md) |
| 开发 | [贡献规范](../CONTRIBUTING.md)、[评审流程](development/review-process.md)、[测试与证据](development/testing.md) |
| 历史与验收 | [评审索引/原路径映射](reviews/README.md)、[逐问题状态台账](reviews/status.md)、[验证记录](../validation/README.md) |

架构描述当前组件和权限，协议描述契约与实现差异，指南说明操作，Review 保存历史发现及其基线。不能以规划替代已实现能力，或用后续单项复核覆盖全部历史问题。

## 四种版本

- **产品版本**：Git Tag 与发布元数据。已有 v0.3.1 Tag，但 package/CLI/MCP 仍报 0.1.0，留待 P3 同步。
- **协议版本**：v1/v2 是两种合议行为，可在一个产品版本共存。CLI/MCP 默认 v1，Host 命令默认 v2。
- **Spec 修订**：由设计文档的 Git 历史追踪，不把“第三版设计稿”当作产品版本。
- **Review 轮次**：某个 scope 的 round-01、round-02 等；设计与实现评审分别编号。

## 事实与证据

[问题台账](reviews/status.md)为原始问题提供唯一 ID、修复依据和针对性复核范围。历史报告正文与旧路径映射保留，现行文档使用相对路径。

当前依赖环境可运行回归，不表示干净环境 npm ci 已修复；mock 与真实 E2E 分开，partial 历史结果不升级为通过。P2 未改变源码、默认协议、依赖、版本、CI 或 dist 策略；P3/P4 仍为后续阶段。
