---
type: architecture
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b, Protocol v1/v2
---

# 系统边界与数据流

Witan 是 TypeScript CLI、stdio MCP Server 与多模型合议内核。用户在 Host 中交互；Witan 接收问题，组织审议，返回结构化结果。模型和角色分开配置：同一 transport 可承载不同角色，不绑定某个模型品牌。

```mermaid
flowchart LR
    U[用户] --> H[Host：召集与执行]
    H -->|显式调用| E[CLI 或 stdio MCP]
    E --> C[配置与 Provider 解析]
    C --> V1[Protocol v1]
    C --> V2[Protocol v2]
    V1 --> P[无工具 Provider 调用]
    V2 --> P
    P --> M[配置的模型端点]
    V1 --> R[结构化结果]
    V2 --> R
    R --> H
```

Host 负责向 Witan 提供必要上下文；只给路径不等于传入文件内容。Witan 当前没有读取用户工程、执行行动项或接管本地软件的通用执行器。模型输出是待校验材料，Host 是否执行还取决于结果状态与用户授权。

## 三个调用面

| 调用面 | 默认协议 | 配置入口 |
| --- | --- | --- |
| CLI `deliberate` | v1 | `-c` 指定 YAML，或默认用户配置 |
| MCP `deliberate` | v1 | server 启动参数 `-c`；每个 job 读取配置 |
| Host `/deliberate` 命令文档 | v2 | 命令显式向 CLI 传 `--protocol` |

见 [CLI](../../src/cli.ts)、[MCP JobManager](../../src/mcp/jobs.ts)、[Host 命令](../../commands/deliberate.md)。Host 命令是集成材料，并非已自动安装到所有 Host 的能力。

## 审议与执行权限

v1 在可用性预检之前做受限读准入：`toolPolicy: disabled` 按构造通过，否则要有与本次实现+配置匹配的证据，失败则该参与者降级排除。v2 先做可用性预检（CLI 可能跑到 `--version`），再检查证据，失败则整场 blocked。codex-cli 的 `sandboxed` 声明没有受限读 binding，不准入；未配置 `restricted_read` 的 claude-code 同样不准入。不能把空目录、只读参数或订阅登录当作准入证明。

API transport 当前不发送模型工具参数；自定义适配器也必须明确声明工具策略。该边界约束 Witan 的调用方式，不保证外部端点实现、模型回答或账户始终可用。详情见 [Provider 指南](../guides/providers.md)。

## 运行状态与资源

v1 返回 `completed/partial/blocked`；v2 返回 `completed/blocked/deadlock`，两者结构不相同。MCP 把 job 生命周期包在协议结果外；v2 `deadlock` 在 job 层归为 `partial`，原生状态保留在 `status_v2` 与 `v2_result`。不要仅检查顶层是否返回了 JSON。

终态 job、handoff、quota 与阶段断点默认落盘，重启可恢复；运行中 job 不作为 running 恢复。`WITAN_STATE_VOLATILE=1` 不落盘。`max_duration_ms` 到期会中止运行，job 以终态 `timeout` 落盘，不制造结果，也不在后台继续；EOF/信号关闭走独立的取消与资源清理路径，见 [MCP 集成](../guides/mcp-integration.md)。

## 已验证范围与限制

当前基线的现有回归测试覆盖 mock 协议、SDK/fetch 替身、实际受控 CLI 进程树与 MCP stdio。历史真实模型运行仍有 [partial 记录](../../validation/README.md)，不能据测试数量推断真实模型 E2E 已成功。

v2 有 token 启发式预算和审计链实现，但真实 usage、计费硬上限、审计事件不可变性与完整重放等仍有[未关闭限制](../reviews/status.md)。默认 embedding 是保守 null adapter，未接入真实 embedding 模型。当前入口对配额的覆盖范围见[配置指南](../guides/configuration.md)。

模块定位见[组件说明](components.md)，未来工作见 [ROADMAP](../../ROADMAP.md)。本文件记录当前边界，不替代协议规范或历史评审。
