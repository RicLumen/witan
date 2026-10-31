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
| [src/cli.ts](../../src/cli.ts) | `init`、`doctor`、`presets`、`models`、`deliberate`、`tune`、`state`、`auth`、`mcp`；协议选择和报告输出 | 加载配置，调用 v1/v2 或启动 MCP |
| [src/config/](../../src/config/) | YAML 加载、环境变量展开、角色与运行时参数校验 | v1 与 MCP 校验入口共享；v2 配置另由 consensus 类型模块校验 |
| [src/providers/factory.ts](../../src/providers/factory.ts) | transport 构造、可用性解析、Provider 资源作用域 | 接受角色指定的 participant ID，不指定决策模型品牌 |
| [src/providers/api/](../../src/providers/api/) | OpenAI chat-completions、Gemini 官方 SDK、gateway chat | 预检与生成分开；这些 transport 不向模型传 tools |
| [src/providers/cli/](../../src/providers/cli/) | CLI 参数、输出解析、期限、进程树与自建目录释放 | codex-cli 不能进入审议；claude-code 仅在 `restricted_read` 且证据匹配时准入 |
| [src/deliberation/](../../src/deliberation/) | 与 v2 共存的 Protocol v1：轮次、总结、核验、决策与解析 | 内含共享 QuotaScheduler/QuotaLedger，MCP 注入共享账本；v2 未注入时由引擎自建调度器 |
| [src/consensus/](../../src/consensus/) | Protocol v2 六阶段、计票、风险、确认、预算与审计 | `protocol.ts` 编排，`host.ts` 计算，`prompts.ts` 构造材料，`types.ts` 定义结构 |
| [src/consensus/embedding.ts](../../src/consensus/embedding.ts) | 可插拔 embedding 接口和测试替身 | 默认 `NullEmbeddingProvider` 返回 null。候选池不超过 3 且至少两个入围时，协议改请 decider 一次判断是否相同；更大的池仍保守不合并 |
| [src/mcp/server.ts](../../src/mcp/server.ts) | 换行 JSON-RPC、MCP 工具分发和关闭 | 当前为手写 tools-only stdio 实现，不是 HTTP 服务 |
| [src/mcp/jobs.ts](../../src/mcp/jobs.ts) | 参数校验、异步 job、缓存、共享配额、结果封装 | 终态 job 经 `src/persistence/` 落盘恢复；v1/v2 结果分别保留 |
| [src/persistence/](../../src/persistence/) | 状态持久化：耐久写（fsync)、单写者锁、jobs/quota/checkpoints、handoff 事件流与重放、state export | 终态 job 与断点见 [persistence spec](persistence.md) 与 [checkpoint-resume](../protocols/checkpoint-resume.md)；运行中 job 不作为 running 恢复 |
| [src/utils/](../../src/utils/) | AbortSignal 上下文、可取消等待、重试与 Retry-After | 被调度器、Provider 与 job 使用 |
| [commands/](../../commands/) | Host 手动召集命令的集成材料 | `/deliberate` 默认 v2；不能当作 CLI 的默认值 |
| [scripts/test-mcp-client.mjs](../../scripts/test-mcp-client.mjs) | 可跨 cwd 的 CLI/MCP mock smoke | 版本、schema、默认 v1 和预期 partial；Linux 同组后代有界清理，晚到错误仍使 smoke 失败 |
| [dist/](../../dist/) | TypeScript 编译生成且被 Git 跟踪的发布产物 | 包的 bin 入口是 `dist/cli.js`；仍需随源码同步构建 |

`src/**/*.test.ts` 与根目录隐藏的 `.review-slice12-r2.test.ts` 都参与当前 Vitest 收集；隐藏文件没有在本轮搬迁。现有测试与历史探针的证据层级见[测试指南](../development/testing.md)。

Provider preset 目录、`witan models`、Host 行动交接与 HIL 已实现（入口为 `src/models/`、`src/handoff/`）。终态 job、handoff、quota 与阶段断点已落盘（`src/persistence/`、`resume_deliberation`）。gateway transport 与 magpie 预设已有代码；统一 API spec 仍是 draft，锁定条件见 [生产就绪验收](../protocols/unified-api-access.md#uaa-lock-criteria)。通用 Executor 尚未实现。不能根据接口注释或依赖包存在推断未列出的能力已完成。

返回[架构总览](overview.md)或[文档导航](../README.md)。
