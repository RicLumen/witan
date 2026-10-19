# Witan

> 诸模型共议，由 Host 决断并执行。Many models deliberate, one executes.

Witan 是模型无关的 **TypeScript CLI + stdio MCP Server + 多模型合议内核**。用户在 Codex 等 Host 中提出问题，Witan 组织多个配置的模型审议并返回结构化结果，执行权限保留给 Host。当前不提供独立聊天 Web UI 或通用执行器。

角色、模型和 transport 分开配置；Provider 必须报告实际可用性。协议中立描述的是适配边界，不表示任意服务端点或 CLI 订阅都已可用于审议。某个角色缺席或输出无效时，结果应明确降级，不伪造成功。

## 当前能力

| 范围 | 当前状态与限制 |
| --- | --- |
| Protocol v1 | 已实现盲答、交叉质疑、总结、核验、决策；冻结维护；completed/partial/blocked 三态 |
| Protocol v2 | 已实现六阶段共识与结构化行动包；仍有预算、审计及部分协议校验的已知限制，见[台账](docs/reviews/status.md) |
| CLI 与 MCP | init/doctor/deliberate/mcp 已实现；MCP 为 stdio 异步 job，不提供持久任务存储 |
| Provider | 审议可用路径为 openai-compatible、gemini-api 与 mock；CLI 适配器存在，但当前不能通过零工具审议准入 |
| 默认 embedding | 保守 null adapter，不接真实 embedding 模型，默认不执行语义合并 |
| 端到端证据 | 现有离线回归可验证；保留的真实模型记录是 partial，不能宣称真实 E2E 全面通过 |
| 规划能力 | 模型发现/多选、presets、Executor、阶段持久化、HIL 和网关专用适配尚未实现 |

架构边界见[总览](docs/architecture/overview.md)，准确 transport 矩阵见[Provider 指南](docs/guides/providers.md)，未来安排见 [ROADMAP](ROADMAP.md)。

## 最小使用路径

1. 开发与测试推荐使用 Node.js 24 LTS（已验证 24.19.0），并准备依赖。**当前原生 npm ci 存在锁文件可选平台条目缺失问题**，新机器零配置安装尚未通过验证；锁定工具链的版本范围、已有依赖环境的准备和可重复检查见[快速开始](docs/guides/quickstart.md)。
2. 在仓库根运行 `npm run build`，再运行 `node dist/cli.js --help`。源码开发可用 `npm run dev -- --help`。
3. 按快速开始使用两名 mock 做离线检查，或按[配置指南](docs/guides/configuration.md)准备真实 API 配置。`node dist/cli.js init` 只生成起始模板，默认 CLI 角色和模型需要替换或核对，不能直接当作可用服务。

原生 CLI 示例：

```bash
node dist/cli.js doctor -c "$HOME/.witan/config.yaml"
node dist/cli.js deliberate "你的问题" --protocol v1 -c "$HOME/.witan/config.yaml"
node dist/cli.js deliberate "你的问题" --protocol v2 -c "$HOME/.witan/config.yaml"
node dist/cli.js mcp -c "$HOME/.witan/config.yaml"
```

这些命令需要用户已配置的 Provider 和环境变量。doctor 仅做预检，不能证明真实生成额度；输出 JSON 或进程成功退出也不等于业务状态成功。MCP Host 如何启动进程、解析 job 和轮询结果见[MCP 集成](docs/guides/mcp-integration.md)。

## 协议与版本

| 调用面 | 未显式选择时 |
| --- | --- |
| 直接 CLI deliberate | Protocol v1 |
| MCP deliberate | Protocol v1 |
| Host `/deliberate` 命令文档 | Protocol v2，显式传给 CLI |

v1/v2 可在同一个产品版本共存，不将 v2 称为产品 2.0.0。仓库已有产品 Tag `v0.3.1`，但 package.json、CLI 和 MCP server 元数据仍报告 `0.1.0`；这是待 P3 修复的版本显示偏差，本轮没有修改版本或历史 Tag。Spec 修订和 Review 轮次也各自独立编号。

## 文档入口

- [文档导航](docs/README.md)：架构、协议、使用与研发指南。
- [Protocol v1](docs/protocols/deliberation-v1.md) / [Protocol v2](docs/protocols/consensus-v2.md)：行为、状态与已知限制。
- [贡献规范](CONTRIBUTING.md) / [测试说明](docs/development/testing.md)：分支、质量门与证据范围。
- [历史评审](docs/reviews/README.md) / [逐问题台账](docs/reviews/status.md) / [验证记录](validation/README.md)：发现、修复与验收依据。
