---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b, existing installed dependencies
---

# 测试、构建与证据范围

开发与完整回归推荐使用 Node.js 24 LTS（已验证 24.19.0）；锁定工具链的其他版本范围见[快速开始](../guides/quickstart.md)。完整现有回归还需要 Python 3 和 Linux/POSIX 进程测试能力。当前云环境已有依赖；干净环境的原生 npm ci 仍因锁文件缺项失败，属于 P3 前置阻塞。不要通过升级依赖、改锁或禁用验证让纯文档 P2 看似完成安装整治。

## 质量门与入口

在仓库根运行，保留命令的真实退出码和本轮日志：

```bash
npm test -- --maxWorkers=2
./node_modules/.bin/tsc --noEmit
npm run build
git diff --check
```

纯文档变化还应执行 `git diff --exit-code -- dist`。本轮基线和文档完成后的已安装依赖测试均为 **11 文件、255 项通过**；这是记录，不是未来必须凑齐的固定数量。根目录隐藏 `.review-slice12-r2.test.ts` 的 40 项也包含在当前收集中，不要因名字隐藏就跳过。

仅检查入口和元数据，不连接真实模型：

```bash
node dist/cli.js --help
node dist/cli.js deliberate --help
node dist/cli.js mcp --help
```

`npx tsc --noEmit` 在本地依赖已安装时等效于上面的 TypeScript 二进制；优先用本地路径，避免无依赖时 npx 另行下载不匹配版本。

## 测试分布

| 入口 | 主要证据 |
| --- | --- |
| [v1 基础测试](../../src/witan.test.ts)、[隐藏复核回归](../../.review-slice12-r2.test.ts) | 轮次隔离、角色降级、输出信任链及历史复现 |
| [输出](../../src/deliberation/output-r2.test.ts)、[调度](../../src/deliberation/scheduler-r2.test.ts)、[配置](../../src/config/config-r2.test.ts) | 非法字段、真实 SDK/fetch 替身、重试计数、账户组与参数边界 |
| [CLI 受控进程](../../src/providers/cli/cli-r2.test.ts)、[API 取消](../../src/providers/api/cancellation-r2.test.ts) | 无工具准入、期限、取消、进程树和所有权清理 |
| [MCP](../../src/mcp.test.ts)、[实际 stdio](../../src/mcp/mcp-r2.test.ts) | JobManager、报文、跨 job 配额、EOF/信号与关闭 |
| [v2 协议](../../src/consensus.test.ts)、[v2 回归](../../src/consensus-fixes.test.ts) | 计票、合并、风险、确认、原生结果与局部失败分支 |

## 证据级别

- 类型检查/构建证明当前代码能通过对应工具，不证明运行时协议正确。
- 普通 mock 的固定文本会触发预期 partial；脚本化 mock 可验证具体成功与拒绝分支，均不证明真实模型兼容性。
- SDK/fetch 替身和实际受控子进程验证传输、重试、取消及资源行为，不证明真实账户、订阅或生产服务额度。
- 历史真实运行见 [validation](../../validation/README.md)，2026-10-18 记录仍为 partial。测试通过不能追溯改变它。
- 历史报告中未保留的临时探针，不能仅凭报告中的命令宣称本轮已重跑。台账注明历史基线和针对性范围。

## 文档与零行为差异

链接检查区分活动文档相对链接与历史绝对链接。P1 留存 136 处不可达的历史绝对链接，本轮不批量改写；新增活动文档不能引入断链或机器私有绝对路径。导航至少从首页分别到达 v1/v2、MCP 和问题台账。

P2 以合并 P1 后的 main 为 BASE，检查 `git diff BASE -- src/ dist/ package.json package-lock.json commands/ scripts/` 应为空，另确认历史 Review/briefs、E2E 记录、隐藏测试和旧 Tag 没有变化。不要顺手移动测试或改变 dist 管理方式。
