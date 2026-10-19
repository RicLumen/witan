# Witan 路线图

> 核对日期：2026-10-19；P3 基于 main f7e9d57。当前包产品版本 0.3.2 尚未发布，历史 Tag 至 v0.3.1。本文是规划，不是交付承诺。

## 已实现与有限支持

| 范围 | 当前状态 |
| --- | --- |
| Protocol v1 | 盲答、交叉质疑、总结、核验、决策；冻结维护 |
| Protocol v2 | 六阶段共识、风险与确认包；仍有[逐项限制](docs/reviews/status.md) |
| CLI/MCP | CLI 开发入口和 stdio 异步 job 已实现；无持久化恢复 |
| Provider | API 与 mock 可进入零工具审议；CLI 适配器存在但不满足准入；不支持原生 anthropic-api/gemini-cli |
| 文档治理 | P1/P2 已分别通过 PR #1/#2 合并，架构、指南、历史索引与台账已建立 |
| 安装与发布治理 | P3 已补齐锁文件、统一版本、提供可移植 mock smoke、CI 配置及发布流程；远端 CI 与独立 Review 尚待执行 |

Slice 1/2 有通过的修复回归，不能一概称“全部评审闭环”；v2 R4 只针对四个指定问题通过。真实模型 E2E 的 partial 记录仍保留，见[验证记录](validation/README.md)。

## 已知限制与工程阻塞

- **L1 / CV2-I-R01**：实际 token/usage、输出硬上限和尝试级预算仍有缺口；字符估算不是账单硬上界。
- **L2 / CV2-I-R19**：审计事件可变、重放材料与迟到事件证据不完整，不能宣称完整可重放或不可篡改。
- **v2 其余限制**：R-03、R-05、R-07、R-14、R-16 仍在历史已知限制范围；R-24 在共享重试修复后缺少完整针对性再验收，标记 needs-verification。各条原严重度、最近复核与范围见[台账](docs/reviews/status.md)。
- **入口配额差异**：MCP v1/v2 有共享账本，直接 CLI v2 未注入调度器，不能承诺所有入口都执行 RPM/RPD；已单独登记 [CLI-V2-SCHEDULER](docs/development/known-issues.md)，P3 不修复。
- **P3 验收边界**：本地干净 npm ci 与回归通过；[CI](.github/workflows/ci.yml)需推送后取得实际 Run 结果，未设置分支保护，未执行正式发布。证据见[验证记录](validation/README.md)。

## 已锁定的产品方向

由用户通过 `/deliberate` 等显式命令召集；Witan 不静默自动开会。用户在 Host 中交互，Host 提供简报、接收结果并决定执行，Witan 的模型只审议。角色和端点配置保持模型无关，但运行时支持以现有实现为准。

原生 API/CLI 适配器与本地网关预设是不同工作。当前 OpenAI-compatible 支持自定义兼容端点，不等于已经提供网关发现或订阅中转的成套集成。v2 Spec 中旧的建议制/触发清单描述与当前产品方向的差异见其头部状态说明。

## 尚未实现的产品工作

1. `witan models` 模型发现和多选参与者。
2. Provider preset 目录，减少手写 endpoint/key/model 配置。
3. Executor 进程运行器；现有行动交接不等于执行闭环已完成。
4. 阶段状态机持久化和重启恢复。
5. HIL 交接流程，处理 Host 到不了的软件或实体环境。
6. 网关专用适配预设；在原生路径完善后再考虑。

每项独立确认范围并先写 Spec。源码模块化属于 P4 独立议题，不能作为整理文档的附带改动。新成员可从台账中证据明确的限制项入手，由 RicLumen 决定产品优先级与架构取舍。
