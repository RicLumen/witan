---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: P3-R2 based on main b85664e, Node 24.19.0 / npm 11.9.0
---

# 测试、构建与证据范围

可复现验证使用 Node.js **24.19.0**、npm **11.9.0**；其他版本范围见[快速开始](../guides/quickstart.md)。完整回归还需要 Python 3 和 Linux/POSIX 进程测试能力。P3 已补齐 49 个 optional 锁文件条目，没有改变已有依赖版本；干净安装与原始失败记录见[validation](../../validation/README.md)。

## 质量门与入口

先在工作分支构建并提交对应 dist，再在另一份干净检出的仓库根运行，保留命令的真实退出码和本轮日志。npm ci 会清空该目录的 node_modules：

```bash
npm ci
npm test -- --maxWorkers=2
npx tsc --noEmit
npm run test:types
npm run build
git diff --exit-code -- dist/
test -z "$(git ls-files --others --exclude-standard -- dist/)"
bash scripts/check-dist.sh
node scripts/test-mcp-client.mjs
git diff --check
```

P2 历史记录为 **11 文件、255 项通过**；P3 原先增加 5 项 smoke 回归，合计 12 文件、260 项；P3-R2 针对晚到错误和进程组生命周期再增加 21 项，合计 281 项。总数是证据，不是未来必须凑齐的固定数量。根目录隐藏 `.review-slice12-r2.test.ts` 的 40 项也包含在当前收集中，不要因名字隐藏就跳过。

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
| [smoke 回归](../../scripts/test-mcp-client.test.ts) | 实际 dist CLI/MCP 版本与默认 v1；跨 cwd、粘性失败、尾部解析、版本预检/MCP 同组后代、取消/超时/清理错误与宿主退出 |
| [v1 基础测试](../../src/witan.test.ts)、[隐藏复核回归](../../.review-slice12-r2.test.ts) | 轮次隔离、角色降级、输出信任链及历史复现 |
| [输出](../../src/deliberation/output-r2.test.ts)、[调度](../../src/deliberation/scheduler-r2.test.ts)、[配置](../../src/config/config-r2.test.ts) | 非法字段、真实 SDK/fetch 替身、重试计数、账户组与参数边界 |
| [CLI 受控进程](../../src/providers/cli/cli-r2.test.ts)、[API 取消](../../src/providers/api/cancellation-r2.test.ts) | 无工具准入、期限、取消、进程树和所有权清理 |
| [MCP](../../src/mcp.test.ts)、[实际 stdio](../../src/mcp/mcp-r2.test.ts) | JobManager、报文、跨 job 配额、EOF/信号与关闭 |
| [v2 协议](../../src/consensus.test.ts)、[v2 回归](../../src/consensus-fixes.test.ts) | 计票、合并、风险、确认、原生结果与局部失败分支 |

## Smoke 异常回归与边界

[受管进程辅助模块](../../scripts/smoke-process.mjs)仅服务测试工具，没有替换生产 Provider。当前只支持 Linux/procfs；其他系统显式失败，主动 setsid 脱离的进程不在同组回收保证内。stdout/stderr 分别限制为 64 KiB，最终成功必须等到流尾检查、进程退出和清理结束。无 pending 时发生的晚到错误也会保留；清理错误不能覆盖首个主错误。

进程树回归在独立 Node 宿主中调用同一 runSmoke API，并用 Python 的 Linux subreaper 仅执行 waitpid，便于断言孤儿 PID 最终消失；它不发送清理信号。7 秒看门狗只救援失败测试，正常回收用例明确断言从未触发。永久 EPERM 故障注入是例外：先由 subreaper 确认 Node 宿主已自行退出 1，再由测试清理被故意拒绝终止的进程组；它验证错误和宿主有界退出，不宣称权限不足时能杀死进程。

## 证据级别

- 类型检查/构建证明当前代码能通过对应工具，不证明运行时协议正确。
- 普通 mock 的固定文本会触发预期 partial；脚本化 mock 可验证具体成功与拒绝分支，均不证明真实模型兼容性。
- SDK/fetch 替身和实际受控子进程验证传输、重试、取消及资源行为，不证明真实账户、订阅或生产服务额度。
- 历史真实运行见 [validation](../../validation/README.md)，2026-10-18 记录仍为 partial。测试通过不能追溯改变它。
- 历史报告中未保留的临时探针，不能仅凭报告中的命令宣称本轮已重跑。台账注明历史基线和针对性范围。

## 文档与零行为差异

链接检查区分活动文档相对链接与历史绝对链接。P1 留存 136 处不可达的历史绝对链接，P2 恢复的设计报告另有 44 处，均不批量改写；新增活动文档不能引入断链或机器私有绝对路径。导航至少从首页分别到达 v1/v2、MCP 和问题台账。

P2 的零源码差异检查适用于当时的纯文档阶段。P3 允许锁文件、版本来源、smoke 和对应 dist 变更，应确认 src/deliberation、src/consensus、commands、MCP schema、历史 Review/briefs、E2E、隐藏测试与旧 Tag 没有变化。dist 仍被跟踪。

[CI](../../.github/workflows/ci.yml)在全部 pull request 与全部分支 push 上使用 Ubuntu 与同一 Node/npm，运行上述质量门（含 `test:types` 与 `scripts/check-dist.sh`）及三个 CLI help，并从其他 cwd 运行 smoke。单元测试设置 `WITAN_REQUIRE_SANDBOX=1`，受限读沙箱不可用时失败而不是跳过。远端 Run 已多次运行通过；本地故障注入只能证明命令会拒绝测试失败和 dist 偏差。正式发布门槛见[发布流程](release-process.md)。
