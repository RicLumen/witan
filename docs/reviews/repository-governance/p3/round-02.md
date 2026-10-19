# P3-R2：MCP smoke 补修自检记录

日期：2026-10-19。执行者：本会话 Codex；本报告记录实现者的针对性回归，独立 Review 尚待执行。

## 基线、来源与状态

- 起点为已合并 P3 PR #3 的 main `b85664ecb0796764dac70836bfe495a3e774d90b`，从它创建 `fix/p3-smoke-lifecycle`，没有继续使用旧 P3 分支。
- 受测修复提交：`ba5cf3da8f6fd2836e799d11daa2bd5f8e3d4a40`。后续提交仅含开发说明、索引、本记录和证据，不改变受测脚本。
- 输入是用户提供的 [P3-R2 补修任务书](briefs/WITAN_P3_R2_SMOKE_FIX_BRIEF.md)，原文归档。任务书指明 R1 的两个问题；原 R1 全文未入库，本报告不补造其余评审结论。
- 两项沿用原 ID，与 [71 项历史台账](../../status.md)分别维护。采用保守的合并口径：本地反例验证通过，等待独立复核后再更新 verified。

| 问题 | 修复与本地证据 | 当前合并口径 |
| --- | --- | --- |
| GOV-P3-R1-01（P2） | 首个错误粘性保存；最终成功延后到 stdout 完整结束、流尾检查和清理完成；四项末尾异常回归通过 | fixed-unverified，待独立 Review |
| GOV-P3-R1-02（P2） | 版本预检与 MCP 共用受管进程组；有界信号升级、输出上限、错误报告与宿主退出回归通过 | fixed-unverified，待独立 Review |

## 修复前反例与新增负例有效性

先在未修改的 main 上运行存量检查：干净 npm ci、12 文件/260 项测试、类型、构建与 dist 检查均通过，见 [基线日志](evidence/round-02/baseline-tests.txt)。
将新增替身与回归放入另一份基线检出，保持 smoke 主脚本为原始 main，选跑两个最小反例：

```bash
npm test -- scripts/test-mcp-client.test.ts --maxWorkers=2 \
  -t 'R1-01 rejects final-same-chunk|R1-02 bounds mcp-tree-hang'
```

实际退出 1、2 项失败：最后合法响应后附非法 JSON 时，旧 smoke 实际退出 0；MCP 同组后代持有管道时，Node 宿主必须由 7 秒测试看门狗救援。其余 24 项在这次定向运行中未选，不计作通过，见 [完整失败记录](evidence/round-02/regressions-before.txt)。这些失败发生于修复前，保留原证据。

先单独修复错误粘性与流尾判定，四项 R1-01 回归均通过，见 [分步验证](evidence/round-02/sticky-phase.txt)，再统一进程生命周期。
最终另在隔离检出做两次变异验证，随后逐字恢复文件并确认检出干净：

| 故意破坏的行为 | 新增回归的实际结果 |
| --- | --- |
| 忽略非法 JSON 解析错误 | 最后响应后的非法行用例失败，退出 1；[日志](evidence/round-02/mutation-late-error.txt) |
| 将进程组信号改为只发给直接子进程 | 后代持有管道用例触发看门狗断言，退出 1；[日志](evidence/round-02/mutation-direct-child-only.txt) |

变异只存在于临时检出，不进入提交；这些是故意失败的证据，不能计入正向测试通过数。

## 实现边界

[主 smoke](../../../../scripts/test-mcp-client.mjs)保留 runSmoke 的调用约定、mock 配置及 v1 固定结果断言。所有解析、IO、退出、期限与 Abort 错误汇入首个失败；没有 pending 时发生的错误也会保留。成功文案只在流结束、尾部检查、进程组清理与临时配置删除之后输出。主错误和清理错误同时存在时，通过 AggregateError 保留首个主错误为 cause/首项，并报告清理错误。

采用严格的工具探针策略：仅接受与 outstanding ID 对应的 JSON-RPC 2.0 响应；额外通知、未知/重复 ID 均失败。空白行允许，无换行的非空残余失败，包括可解析 JSON 的无换行尾部。这只是 smoke 的判断策略，没有改变生产 MCP Schema 或 API。

[辅助模块](../../../../scripts/smoke-process.mjs)只服务测试工具；版本预检和 MCP 都使用独立进程组。回收依次为 EOF 等待 1 秒、SIGTERM 等待 0.5 秒、SIGKILL 等待 1 秒，期限采用单调时钟。父进程退出或 close 不代表同组后代消失；stdout/stderr 分别限制为 64 KiB。ESRCH 作为已退出处理，其余实际 kill 错误保留。失败收尾会销毁本宿主的管道句柄并 unref 子进程，避免清理失败造成宿主永久挂起。

当前仅支持 **Linux/procfs**；其他系统显式报错，不把负 PID 信号当成 Windows 接口。procfs 会跳过无关进程不可读的元数据；若没有看到目标组成员，仍以 kill(0) 保守判断，不用不可见性证明退出。孤儿僵尸不能执行或持有管道，其最终 waitpid 由 OS reaper 完成。主动 setsid 脱离原组的进程不在完全回收保证内。

## 回归范围与清理证据

[smoke 测试](../../../../scripts/test-mcp-client.test.ts)从 5 项扩展为 26 项，新增 21 项，覆盖：

- 最后响应同次写入或延迟写入后的非法行、无换行尾部、未知 ID，以及早期非法 JSON、提前退出和 failed 结果；所有错误用例不输出成功文案。
- MCP 父进程忽略 SIGTERM、后代继承 stdout/stderr；版本预检正常退出后留下继承管道或主动关闭 stdio 的后代；预检挂起或退出错误。
- 版本预检和 MCP 的外部 Abort；stdout/stderr 输出超限；spawn ENOENT；主错误加清理 EPERM；仅清理失败；永久 kill 拒绝时宿主有界退出。
- 真实 dist CLI/MCP 的跨 cwd 正常 mock 路径：版本 0.3.2、默认 v1、partial、5 次调用、空行动项。

独立 Node 宿主调用同一 runSmoke API。Linux Python [subreaper 替身](../../../../scripts/test-fixtures/smoke-reaper.py)只等待孤儿并记录宿主真实退出，不发送终止信号；正常资源回收用例均断言看门狗没有触发、已知 PID 经 waitpid 后消失、临时配置删除。

永久 EPERM 注入是有意制造的不可终止条件：先确认 **Node 宿主自行退出 1**，随后由测试发送真实信号清理被故意拒绝的组，subreaper 再 waitpid。它验证错误报告与宿主退出，不声称权限不足时也能完成 kill。该例与正常同组后代回收分别统计，测试结束没有已知可运行的残留进程。

## 最终干净检出质量门

环境：Debian 13 / Linux x64，Node 24.19.0、npm 11.9.0、Python 3.12.14。受测提交另行 clone，无既有 node_modules；使用正常 npm 缓存，不跳过 optional、校验或安装脚本。

| 命令/检查 | 实际结果 |
| --- | --- |
| npm ci（仅指定 cache、no-audit、no-fund） | 退出 0，安装 55 包；[日志](evidence/round-02/clean-install.txt) |
| npm test -- --maxWorkers=2 | 12 文件、281 项通过，0 跳过；[完整输出](evidence/round-02/full-tests.txt) |
| npx tsc --noEmit | 退出 0 |
| npm run build | 退出 0 |
| git diff --exit-code -- dist/ | 退出 0，无产物差异 |
| dist 未跟踪文件空集检查 | 退出 0，无新增编译文件 |
| node scripts/test-mcp-client.mjs | 退出 0；[输出](evidence/round-02/smoke.txt) |
| 从 /tmp 执行同一脚本 | 退出 0；[输出](evidence/round-02/outside-cwd.txt) |
| CLI --version | 0.3.2 |
| git diff --check / 检出状态 | 退出 0，验证和变异恢复后均干净 |

本地完整回归在工作区和最终修复提交的干净检出中各通过一次；没有把未选中的定向测试计作全量成功。[机器可读汇总](evidence/round-02/checks.json)保留正向、失败和故障注入的区别。控制台输出归档仅去 ANSI 控制码和行尾空白，未删失败内容。

## 差异、保留范围与合并待办

修复限定在 scripts 工具、测试/替身及开发说明/本报告。生产 src、dist、CLI/MCP/Host 默认协议、MCP Schema、0.3.2、package/lock、CI workflow、71 项台账、历史 Review/briefs、E2E partial、隐藏测试与旧 Tag 均保持原样；[差异审计](evidence/round-02/audit.json)记录保留结果和活动链接检查。

新分支尚未推送，独立 PR 尚未创建，**最终 HEAD 的真实 GitHub Actions 和独立 Review 未执行，无 CI Run URL**。新增 workflow 的既有配置不能替代本轮异常反例验收，也不能替代独立复核。两项目前不标记独立 verified；满足任务书的反例、CI、Review 条件后再决定合并。

若出现晚到错误误报成功、不能自行退出、非故意注入的残留进程或生产模块变化，应停止合并并复核。本轮未执行 main 合并、Tag、npm/GitHub 发布或 P4。
