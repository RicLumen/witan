---
type: architecture
status: draft
owner: RicLumen
last_verified_at: 2026-10-22
applies_to: implementation through PRs 6–12 and deep-review fixes
---

# 组件与实现入口

| 路径 | 当前职责 | 主要关系 |
| --- | --- | --- |
| [src/cli.ts](../../src/cli.ts) | `init`、`doctor`、`models`、`deliberate`、`mcp` 命令；协议选择和报告输出 | 加载配置，调用 v1/v2 或启动 MCP |
| [src/config/](../../src/config/) | YAML 加载、环境变量展开、角色与运行时参数校验 | v1 与 MCP 校验入口共享；v2 配置另由 consensus 类型模块校验 |
| [src/providers/factory.ts](../../src/providers/factory.ts) | transport 构造、可用性解析、Provider 资源作用域 | 接受角色指定的 participant ID，不指定决策模型品牌 |
| [src/providers/api/](../../src/providers/api/) | OpenAI chat-completions 兼容 API 与 Gemini 官方 SDK | 预检与生成分开；不向模型传 tools |
| [src/providers/cli/](../../src/providers/cli/) | CLI 参数、输出解析、期限、进程树与自建目录释放 | 可用于诊断或适配器测试；当前不能通过无工具审议准入 |
| [src/deliberation/](../../src/deliberation/) | 冻结维护的 Protocol v1：轮次、总结、核验、决策与解析 | 内含共享 QuotaScheduler/QuotaLedger，MCP 注入共享账本；v2 未注入时由引擎自建调度器 |
| [src/consensus/](../../src/consensus/) | Protocol v2 六阶段、计票、风险、确认、预算与审计 | `protocol.ts` 编排，`host.ts` 计算，`prompts.ts` 构造材料，`types.ts` 定义结构 |
| [src/consensus/embedding.ts](../../src/consensus/embedding.ts) | 可插拔 embedding 接口和测试替身 | 默认 `NullEmbeddingProvider` 返回 null，保守不合并 |
| [src/mcp/server.ts](../../src/mcp/server.ts) | 换行 JSON-RPC、MCP 工具分发和关闭 | 当前为手写 tools-only stdio 实现，不是 HTTP 服务 |
| [src/mcp/jobs.ts](../../src/mcp/jobs.ts) | 参数校验、异步 job、缓存、共享配额、结果封装 | 终态 job 经 `src/persistence/` 落盘恢复；v1/v2 结果分别保留 |
| [src/persistence/](../../src/persistence/) | 状态持久化：耐久写（fsync)、单写者锁、jobs/quota 快照、handoff 事件流与重放、state export | 见 [persistence spec](persistence.md)；审议中途不落盘、不续跑 |
| [src/utils/](../../src/utils/) | AbortSignal 上下文、可取消等待、重试与 Retry-After | 被调度器、Provider 与 job 使用 |
| [commands/](../../commands/) | Host 手动召集命令的集成材料 | `/deliberate` 默认 v2；不能当作 CLI 的默认值 |
| [scripts/test-mcp-client.mjs](../../scripts/test-mcp-client.mjs) | 可跨 cwd 的 CLI/MCP mock smoke | 版本、schema、默认 v1 和预期 partial；Linux 同组后代有界清理，晚到错误仍使 smoke 失败 |
| [dist/](../../dist/) | TypeScript 编译生成且被 Git 跟踪的发布产物 | 包的 bin 入口是 `dist/cli.js`；仍需随源码同步构建 |

`src/**/*.test.ts` 与根目录隐藏的 `.review-slice12-r2.test.ts` 都参与当前 Vitest 收集；隐藏文件没有在本轮搬迁。现有测试与历史探针的证据层级见[测试指南](../development/testing.md)。

Provider preset 目录、`witan models` 模型发现/多选参与者和 Host 行动交接与执行回执对账已实现（PR #6–#12；入口为 `src/models/`、`src/handoff/`）。状态持久化与重启恢复已实现（入口为 `src/persistence/`，spec 见 [persistence.md](persistence.md)）：落盘的是终态 job、handoff 记录与 quota 账本，审议中途断点续跑仍未实现。当前没有实现通用 Executor、HIL 流程或网关专用预设。不能根据接口注释、依赖包存在或 ROADMAP 条目推断它们已完成。

返回[架构总览](overview.md)或[文档导航](../README.md)。
