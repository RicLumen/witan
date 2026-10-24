---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: P3-R2 based on main b85664e, MCP 2024-11-05 tools-only stdio
---

# MCP 集成与异步任务

仓库根构建后，由 MCP Host 为每个会话启动：

```bash
node dist/cli.js mcp -c "$HOME/.witan/config.yaml"
```

路径和可用 API 配置应由用户提供，不能直接使用尚未配置的起始模板。以 Codex Host 为例，可在仓库根注册绝对可执行路径：

```bash
codex mcp add witan -- node "$PWD/dist/cli.js" mcp -c "$HOME/.witan/config.yaml"
```

这是集成示例，本轮未修改用户的 Host 配置，也未验证真实账户。其他 Host 按各自 MCP 配置方式传入相同命令、参数及必要环境变量。

## 传输与工具

[server.ts](../../src/mcp/server.ts) 是 tools-only stdio 实现，声明协议版本 `2024-11-05`。报文为换行分隔 JSON-RPC 2.0，日志走 stderr，工具业务结果位于 `result.content[0].text` 的 JSON 文本中；工具失败使用 `isError`，报文错误使用 JSON-RPC error。它不是 HTTP 服务。

握手顺序：`initialize` → `notifications/initialized` → `tools/list` → `tools/call`。工具名为 `deliberate` 和 `deliberation_status`。

| deliberate 参数 | 约束与当前语义 |
| --- | --- |
| `question` | 必填非空字符串 |
| `context` | 可选字符串，必要材料应传入内容，不能只假定服务会读路径 |
| `constraints` | 字符串数组；输入到模型，不是额外程序化约束求解器 |
| `candidates` | `{label, description?}` 数组；label 为非空字符串 |
| `protocol` | `v1` 或 `v2`，默认 v1 |
| `effort` | quick/standard/deep，默认 standard；只在 v1 映射 1/2/3 轮 |
| `max_duration_ms` | 正有限数，默认 900000，最大 3600000；软期限，不是停止花费的硬取消 |

第一次调用返回 `{job_id, status, hint}`，之后用 `{job_id: "返回的ID"}` 调用 `deliberation_status`。参数/容量/未知 ID 错误不能当作已创建成功的任务；未提供 request_id 幂等去重，不要因 Host 等待超时就重复开会。

## 生命周期和结果

job 初始为 `running`，软期限先到则为 `timeout`，后台继续，之后可轮询到真实终态。活动任务含 running/timeout，最多 10 个；完成缓存最多 100 个，旧的完成任务会淘汰。job 与账本均在内存中，退出后不恢复。

所有轮询状态具有 `job_id/status/progress/started_at/finished_at` 基础字段；`finished_at` 未结束时为 null。

| 分支 | 额外返回内容 |
| --- | --- |
| 未取得协议结果 | 只有基础进度字段，不能假定已有 conclusion |
| job 执行失败 | 基础字段及 `error`，状态 `failed` |
| v1 结果 | `protocol: v1`、topic、conclusion、confidence、dissent、action_items、participants、stages、calls_made、parse_errors、verification_status、information_gaps、gaps_block_conclusion |
| v2 结果 | `protocol: v2`、protocol_version、status_v2、consensus_level、information_gaps、gaps_block_conclusion、完整 `v2_result`，不强行变为 v1 形状 |

v2 的 `deadlock` 在外层 job 汇总成 `partial`，原生 `status_v2: deadlock` 和空行动仍保留。业务终态为 completed/partial/blocked/failed；Host 应按协议判别解析，不要求每个状态都具有同一组最终结论字段。

## 关闭与验证

stdin EOF、SIGINT、SIGTERM 会进入关闭：拒绝新任务、取消业务上下文并等待受管调用和进程树清理。JobManager 有 5 秒关闭期限，server 有 8 秒宽限及最终 CLI 清理；无法按期清理时记录错误并失败退出。不要把有限期限设计写成对任意外部程序绝无残留的保证。

JobManager 为 v1/v2 注入共享配额账本，跨同一服务内 job 计 RPM/RPD；这不提供跨进程持久账本，也不把 v2 启发式 token 计量变成真实 usage。原生 v2 结果保留的测试与限流遗留项见[问题台账](../reviews/status.md)。

实际受控 stdio、非法报文和关闭测试见 [mcp-r2.test.ts](../../src/mcp/mcp-r2.test.ts)。[test-mcp-client.mjs](../../scripts/test-mcp-client.mjs) 已改为可跨 cwd 的 mock smoke，检查版本、schema、默认 v1 和预期 partial；当前仅支持 Linux/procfs，请求限时 3 秒、主体总期限 20 秒，finally 清理最多另用 2.5 秒。版本预检和 MCP 均按独立进程组清理；最终成功须等待 stdout 完整结束、进程退出和清理完成。额外响应/通知、未知或重复 ID、非法 JSON、无换行的非空尾部均按严格 smoke 策略失败，不能用较早的合法响应覆盖。每个 stdout/stderr 上限为 64 KiB；清理错误会随首个主错误一并报告。这些是客户端检查期限，不是服务端 max_duration_ms；主动 setsid 脱离进程组不在回收承诺内。历史 Codex 集成结论只对当时范围有效，真实模型的 [partial 记录](../../validation/README.md)也仍保留。
