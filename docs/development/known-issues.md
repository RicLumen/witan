# 独立功能问题登记

这里记录治理阶段发现、尚未实施的功能工作，不改变 [71 项历史台账](../reviews/status.md)的编号或验证级别。
本地登记不等于已经创建远端 GitHub issue。

## CLI-V2-SCHEDULER：直接 CLI v2 未注入共享调度器

- 状态：open，待单独确认功能范围；P3 不实施修复。
- 现状：直接 `deliberate --protocol v2` 的 [runDeliberateV2](../../src/cli.ts) 只传 Provider、轮次和事件回调，没有传 scheduler；[v2 meteredCall](../../src/consensus/protocol.ts) 只在传入 scheduler 时走调度。MCP JobManager 已注入共享账本/调度器，两个入口的配额承诺不同。
- 影响：不能承诺直接 CLI v2 按配置执行共享 RPM/RPD 或 quota_group 额度约束；与延期的 token/usage 硬上界问题分别处理。
- 证据：源码调用链核对；本轮没有用真实账号消耗额度复现。
- 后续验收建议：先明确 CLI 单次调用的账户账本生命周期，再以受控 Provider 覆盖 v2 配额组、重试计数、取消和 v1 默认契约；单独 Review。

使用者当前可通过 [MCP](../guides/mcp-integration.md) 使用已有的共享配额路径，详细边界见[配置指南](../guides/configuration.md)。
