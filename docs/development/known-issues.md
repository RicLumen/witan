# 独立功能问题登记

这里记录治理阶段发现、尚未实施的功能工作，不改变 [71 项历史台账](../reviews/status.md)的编号或验证级别。
本地登记不等于已经创建远端 GitHub issue。

## CLI-V2-SCHEDULER：直接 CLI v2 未注入共享调度器

- 状态：**fixed（2026-10-22）**。v2 引擎改为自带默认 QuotaScheduler（`src/consensus/protocol.ts`，PR #13），CLI 接入与 MCP 共享的持久 quota 账本（`src/cli.ts`，PR #15），两个入口的配额语义已一致；以下为历史发现记录。尝试级 token 精确计量仍是独立延期项（见 ROADMAP L1），不随本条关闭。
- 历史现状：直接 `deliberate --protocol v2` 的 [runDeliberateV2](../../src/cli.ts) 只传 Provider、轮次和事件回调，没有传 scheduler；[v2 meteredCall](../../src/consensus/protocol.ts) 只在传入 scheduler 时走调度。MCP JobManager 已注入共享账本/调度器，两个入口的配额承诺不同。
- 影响：不能承诺直接 CLI v2 按配置执行共享 RPM/RPD 或 quota_group 额度约束；与延期的 token/usage 硬上界问题分别处理。
- 证据：源码调用链核对；本轮没有用真实账号消耗额度复现。
- 后续验收建议：先明确 CLI 单次调用的账户账本生命周期，再以受控 Provider 覆盖 v2 配额组、重试计数、取消和 v1 默认契约；单独 Review。

使用者当前可通过 [MCP](../guides/mcp-integration.md) 使用已有的共享配额路径，详细边界见[配置指南](../guides/configuration.md)。
