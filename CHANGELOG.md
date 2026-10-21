# Changelog

记录可核实的用户可见变化，分类遵循 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)。
产品版本采用 SemVer，与合议协议 v1/v2 分开编号。

## [Unreleased]

### Added

- `witan models` 模型发现 + 多选参与者（spec：docs/guides/witan-models.md）。
- Provider preset 目录：`witan presets` 列表 + `witan models --preset <id> [--as <name>]` 一键生成连接（spec：docs/guides/provider-presets.md）。
- Host 行动交接与执行回执协议：5 个 MCP 工具（create_handoff / add_host_action / report_disposition / report_receipt / handoff_status），决策包快照交接 + host 处置/回执对账（spec：docs/protocols/handoff-receipts.md）。
- 架构、协议、配置、Provider、MCP 和研发指南，历史 Review 导航与逐问题台账（P1/P2）。
- PR/main push 的只读 GitHub Actions 工作流：干净安装、离线测试、类型、构建、dist 一致性和 CLI/MCP smoke。
- 发布流程与 PR 模板；CI 的首次远端运行仍待推送后验证。

### Changed

- 当前包版本由负责人确认为 `0.3.2`；CLI 和 MCP 产品版本统一读取 package.json。该版本尚未打 Tag 或发布。
- MCP 客户端 smoke 使用仓库相对入口和独占临时配置，可跨工作目录运行；请求、总时长及进程清理均有期限。

### Fixed

- 补齐锁文件中 esbuild、Rollup 和 fsevents 的 49 个可选平台条目；已有依赖版本和声明范围没有变化。

## 历史记录边界

仓库保留 `v0.1.0`、`v0.2.0`、`v0.3.0`、`v0.3.1` 四个历史 Tag，本文件不补造发布日期或 GitHub Release。
旧包元数据曾为 `0.1.0`，不能据 Tag 推断过去 npm 包的实际版本。
原始 [Review](docs/reviews/README.md) 和 [E2E partial 记录](validation/README.md)保留原结论；本轮治理没有关闭延期的业务缺陷。
