# Witan 文档导航

[项目首页](../README.md)说明产品定位和最小入口；[ROADMAP](../ROADMAP.md)说明已知限制与未来安排。文档基于 main f7e9d57 及 P3 安装/版本治理改动核对（历史基线，2026-10-19）；当前状态以 [ROADMAP](../ROADMAP.md) 的核对日期为准。

## 架构、协议与使用

| 分类 | 文档 |
| --- | --- |
| 架构 | [系统边界与数据流](architecture/overview.md)、[组件与实现入口](architecture/components.md) |
| 协议 | [Protocol v1](protocols/deliberation-v1.md)、[Protocol v2](protocols/consensus-v2.md)、[群聊草案 v3](protocols/group-chat-v3.md)（draft；Ricardo 锁定前无实现）、[统一 API 接入](protocols/unified-api-access.md)（draft；锁定条件见该文生产就绪验收） |
| 使用指南 | [快速开始](guides/quickstart.md)、[配置与配额](guides/configuration.md)、[Provider 支持](guides/providers.md)、[MCP 集成](guides/mcp-integration.md)、[交接与人工委派](guides/handoff-and-hil.md)、[信息缺口与补料闭环](guides/information-gaps.md) |
| Host 集成材料 | [手动 /deliberate 命令](../commands/deliberate.md) |
| 开发 | [贡献规范](../CONTRIBUTING.md)、[评审流程](development/review-process.md)、[测试与证据](development/testing.md)、[发布流程](development/release-process.md)、[独立功能问题](development/known-issues.md) |
| 发布材料 | [CHANGELOG](../CHANGELOG.md)、[CI 配置](../.github/workflows/ci.yml)、[PR 模板](../.github/pull_request_template.md) |
| 历史与验收 | [评审索引/原路径映射](reviews/README.md)、[逐问题状态台账](reviews/status.md)、[验证记录](../validation/README.md) |

架构描述当前组件和权限，协议描述契约与实现差异，指南说明操作，Review 保存历史发现及其基线。不能以规划替代已实现能力，或用后续单项复核覆盖全部历史问题。

## 四种版本

- **产品版本**：以 package.json 为单一来源，CLI/MCP 从它读取；发布记录（日期、Tag 与 GitHub Release）见 CHANGELOG。未发布 npm 包，不能据此冒称存在同名 npm 包。
- **协议版本**：v1/v2 是两种已实现的合议行为，可在一个产品版本共存。CLI/MCP 默认 v1，Host 命令默认 v2。群聊式 v3 只有[草案](protocols/group-chat-v3.md)，不是第三种已实现协议，默认不变。
- **Spec 修订**：由设计文档的 Git 历史追踪，不把“第三版设计稿”当作产品版本。
- **Review 轮次**：某个 scope 的 round-01、round-02 等；设计与实现评审分别编号。

## 事实与证据

[问题台账](reviews/status.md)为原始问题提供唯一 ID、修复依据和针对性复核范围。历史报告正文与旧路径映射保留，现行文档使用相对路径。

P3 已补齐可选平台锁文件并验证指定工具链的干净安装，统一产品版本与可移植 smoke；远端 CI 在 P3 当时标注尚待执行，此后已在远端多次运行通过。mock 与真实 E2E 分开，partial 历史结果不升级为通过，71 项台账状态不变。协议默认与 dist 跟踪策略保留，P4 尚未实施。
