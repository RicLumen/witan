---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-29
applies_to: dev, MCP 2024-11-05 tools-only stdio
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

握手顺序：`initialize` → `notifications/initialized` → `tools/list` → `tools/call`。审议工具为 `deliberate`、`deliberation_status`、`resume_deliberation`（断点续跑，见下）。交接与人工委派为 `create_handoff`、`add_host_action`、`report_disposition`、`report_receipt`、`handoff_status`、`create_human_assignment`、`close_human_assignment`（语义见[交接与 HIL](handoff-and-hil.md)）。

| deliberate 参数 | 约束与当前语义 |
| --- | --- |
| `question` | 必填非空字符串 |
| `context` | 可选字符串，必要材料应传入内容，不能只假定服务会读路径 |
| `constraints` | 字符串数组；输入到模型，不是额外程序化约束求解器 |
| `candidates` | `{label, description?}` 数组；label 为非空字符串 |
| `protocol` | `v1` 或 `v2`，默认 v1 |
| `effort` | quick/standard/deep，默认 standard；只在 v1 映射 1/2/3 轮 |
| `max_duration_ms` | 正有限数，默认 900000，最大 3600000。到期中止运行，job 成为终态 `timeout`，不制造结果，也不在后台继续调用模型。这不是 MCP 传输超时 |

第一次调用返回 `{job_id, status, hint}`，之后用 `{job_id: "返回的ID"}` 调用 `deliberation_status`。参数/容量/未知 ID 错误不能当作已创建成功的任务；未提供 request_id 幂等去重，不要因 Host 等待超时就重复开会。

## 生命周期和结果

job 初始为 `running`。`max_duration_ms` 到期则中止运行，状态成为终态 `timeout`（无结果）。活动任务只有 `running`，最多 10 个；完成缓存（含 `timeout`）最多 100 个，旧的完成任务会淘汰。

默认持久：终态 job 写入 `jobs.json`（重启后恢复，上限 100），handoff 写入 `handoffs.jsonl`，quota 写入 `quota.json`，阶段断点写入 `checkpoints.json`。运行中 job 不作为 `running` 落盘；进程退出后内存里的 running/timeout 记录不在。优雅关闭会把进行中 job 刷成断点并暂停，而不是记失败。`WITAN_STATE_VOLATILE=1` 不落盘，进程结束即丢失。

内存中的 job 具有 `job_id/status/progress/started_at/finished_at`，以及外层 `runtime_metadata`（思考强度快照，未记录为 null）和 `quota_pools`（结算时的池观测；未记录为 null，结算后无观测为 `{}`）。`finished_at` 未结束时为 null。停写或 volatile 时响应可带 `persistence`。派生的 `checkpointed` 视图只有 `job_id/status/protocol/phase/updated_at`（以及同样的 `persistence`），没有 progress 或结论字段。

| 分支 | 额外返回内容 |
| --- | --- |
| 未取得协议结果 | 只有基础进度字段，不能假定已有 conclusion |
| job 执行失败 | 基础字段及 `error`，状态 `failed` |
| v1 结果 | `protocol: v1`、topic、conclusion、confidence、dissent、action_items、participants、`participant_labels`（id → 整场匿名标签；模型在运行中只看到标签）、stages、calls_made、parse_errors、verification_status、receipts、information_gaps、gaps_block_conclusion |
| v2 结果 | `protocol: v2`、protocol_version、status_v2、consensus_level、information_gaps、gaps_block_conclusion、外层 `receipts`（`collectV2Receipts`，与结果里的 `usage` 账本同一批记录；旧结果没有 `usage` 时为 `[]`）、完整 `v2_result`，不强行变为 v1 形状 |

v2 的 `deadlock` 在外层 job 汇总成 `partial`，原生 `status_v2: deadlock` 和空行动仍保留。轮询 `status` 为 `running` / `timeout` / `completed` / `partial` / `blocked` / `failed`，或派生的 `checkpointed`。终态是 completed/partial/blocked/failed/`timeout`。`timeout` 表示 `max_duration_ms` 已中止运行，没有协议结果，断点已删除，不能靠再轮询等到结论。Host 应按协议判别解析，不要求每个状态都具有同一组最终结论字段。

`quota_pools` 与 v1/v2 的 `receipts` 是当前投影，不是统一 API 已经锁定的生产契约。`quota_pools` 只投影加载器接受的池状态（`declared` / `unknown`）。历史记录里的 `pool_state: verified` 投影为 `declared`，不表示归属已核验。v2 外层 `receipts` 从结果的 `usage` 账本投影，不另记一笔用量。锁定条件见 [生产就绪验收](../protocols/unified-api-access.md#uaa-lock-criteria) 的 UAA-L08（已满足：拒绝该词，不是证据绑定已落地）、UAA-L14、UAA-L15。其它未满足行仍在，spec 仍是 draft。

## 断点续跑与 checkpointed 视图

审议跑到一半时（崩溃或 graceful shutdown），最后一个已完成阶段的断点落在 `checkpoints.json`（每 job 仅最新一个，终态结算后删除）。Host 用 `{job_id}` 调用 `resume_deliberation` 续跑：已完成阶段不重跑、已结算调用不重发（v1 轮次文本、v2 阶段调用按 `what` 键恢复，含失败 null；phase 2 的匿名标签映射冻结复用，不重洗）；缺失的调用才发新请求并正常扣账；冻结的 roster/config 不读改动后的配置，凭据从当前来源新鲜解析。resume 的占用在首个异步操作前完成：已有运行任务、已终态（含 `timeout`）、无断点、断点无效都会明确报错，绝不静默新开一局。

内存中无该 job 且磁盘断点有效时，`deliberation_status` 返回派生视图 `status: "checkpointed"`（附断点 phase 与 updated_at，不写回 jobs.json，不占用 `Job.status`）；只要内存中有 job（含 timeout 与全部终态），一律返回其真实状态。CLI 首版不提供 `witan resume`，续跑走 MCP。

## 关闭与验证

stdin EOF、SIGINT、SIGTERM 会进入关闭：拒绝新任务、把进行中 job 的断点（含阶段内已结算调用的 pending）刷盘暂停、取消业务上下文并等待受管调用和进程树清理。暂停的 job 不失败，重启后可 `resume_deliberation` 续跑；被取消的调用不记入 pending，续跑时重发。JobManager 有 5 秒关闭期限，server 有 8 秒宽限及最终 CLI 清理；关闭超时后写盘被停写态拦下，旧边界仍是合法恢复点；无法按期清理时记录错误并失败退出。不要把有限期限设计写成对任意外部程序绝无残留的保证。

JobManager 为 v1/v2 注入与 CLI `deliberate` / `tune` 相同的配额账本：默认计入 `quota.json`，跨进程共享当日 RPM/RPD；`WITAN_STATE_VOLATILE=1` 只在本进程内存记账。这不把 v2 启发式 token 计量变成真实 usage。原生 v2 结果保留的测试与限流遗留项见[问题台账](../reviews/status.md)。

实际受控 stdio、非法报文和关闭测试见 [mcp-r2.test.ts](../../src/mcp/mcp-r2.test.ts)。[test-mcp-client.mjs](../../scripts/test-mcp-client.mjs) 已改为可跨 cwd 的 mock smoke，检查版本、schema、默认 v1 和预期 partial；当前仅支持 Linux/procfs，请求限时 3 秒、主体总期限 20 秒，finally 清理最多另用 2.5 秒。版本预检和 MCP 均按独立进程组清理；最终成功须等待 stdout 完整结束、进程退出和清理完成。额外响应/通知、未知或重复 ID、非法 JSON、无换行的非空尾部均按严格 smoke 策略失败，不能用较早的合法响应覆盖。每个 stdout/stderr 上限为 64 KiB；清理错误会随首个主错误一并报告。这些是客户端检查期限，不是服务端 max_duration_ms；主动 setsid 脱离进程组不在回收承诺内。历史 Codex 集成结论只对当时范围有效，真实模型的 [partial 记录](../../validation/README.md)也仍保留。
