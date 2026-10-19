# 任务：修复 witan slice1/slice2 第二轮复核未关闭的问题（用户已授权你直接改代码）

## 工作方式（重要：防 VM 重启丢进度）
- 直接在 `/home/hatch/workspace/witan` 仓库里工作，**不要**用临时目录。
- 先执行：`cd /home/hatch/workspace/witan && git checkout main && git pull -q && git checkout -b feature/slice12-r2-fixes`
- **每修完 2-3 个问题就 commit 一次**（conventional commits，如 `fix(deliberation): ...`），
  这样即使进程被杀，已修的都在本地分支里。不要等全修完才 commit。
- 不要 push（沙箱推不上远端，宿主会处理）。不要写评审报告。

## 背景
- 复核报告：`/home/hatch/workspace/witan/REVIEW-SLICE12-R2.md`
  （27 项中 17 通过；未关闭：6 P1 + 5 P2；新发现：1 P1 + 1 P2）
- 分支：从 `main` 新开 `feature/slice12-r2-fixes`（`git checkout -b feature/slice12-r2-fixes main`），
  在上面改，改完 push。不要动 `main`，不要动 `src/consensus/`（v2 已冻结）。
- 设计约束：不要把"执行器/TUI 没实现"当问题做；那是明确 deferred 的。

## P1（6 个，必须修）

### Slice1 R01：CLI 的能力和会话边界仍不成立
位置：`src/providers/cli/claude-code.ts:15`、`src/providers/cli/codex.ts:20`、`src/providers/cli/base.ts:68`、`:81`。
现状：Codex 有 read-only sandbox 但保留工具通道；Claude 只有 `--print`，没禁内建工具/MCP 工具/用户配置；`toolPolicy: 'sandboxed'` 声明与实际不符；改 cwd 不限制绝对路径读取，不隔离 HOME 配置。
改法：按支持的 CLI 版本显式关闭内建/MCP 工具和会话上下文加载（Claude 加 `--tools ""` 等；查各 CLI 的官方 flag，不要猜），或提供独立运行环境；**不能兑现零工具/隔离的 transport 在研讨预检中明确拒绝**（v2 的 zero-tool 准入已有 `toolPolicy` 机制，可复用/对齐）。用受控工具读写和跨会话读取测试验收。

### Slice1 R06：配额只包住逻辑 chat，没有包住实际请求
位置：`src/deliberation/scheduler.ts:80`、`src/providers/api/openai-compatible.ts:35`、`:46`、`src/utils/retry.ts:31`。
三条复现：(1) SDK 默认重试绕过账本（33ms 内 3 请求，callsMade=1）；(2) 并发 schedule 三个 key 全部执行——预约不原子；(3) 同账户不同 participant ID 各用各的 rpd。
改法：关闭 SDK 自带重试（或把重试纳入调度）；**每次实际请求尝试**（含 Witan 外层重试）统一走调度入口；在首个 await 前原子预约单场总预算；提供显式配额组使同账户别名共用账本；短期限流尊重服务端冷却。`callsMade` 与预算计数口径一致。

### Slice1 R08：结构化字段缺失/类型错误仍能形成"成功"结果
位置：`src/deliberation/output.ts:153`、`:182`、`src/deliberation/protocol.ts:301`、`:321`。
复现：`{"candidates": []}` / `{"passed": true, "issues": "这里报告了问题"}` /
`{"confidence": "high", "dissent": "存在未解决分歧", "approved_actions": []}` → 全部得到
status=completed、parseErrors=[]，非法 issues/dissent 被静默默认成"无问题"。
改法：完整校验所有必填字段及数组元素，要求有效非空结论；**非法 issues/dissent 不能默认成无问题/无分歧**；
解析状态参与阶段及整体状态计算，失败保留原文、返回 unknown/partial，并阻止未验证完整的决策清单作为成功交接。

### Slice1 R10：超时回收只覆盖直接子进程
位置：`src/providers/cli/base.ts:110`、`:122`、`:126`。
复现：替身启动孙进程并忽略 SIGTERM，timeout 后 Promise 拒绝但孙进程存活（5.3 秒实测）。
改法：建立平台适配的**进程组/进程树终止**与等待退出流程（spawn 时 detached/setpgid，kill 整个组）；
统一清理升级定时器；只有确认退出或记录明确回收失败后才完成取消。对默认期限和进程树分别加回归测试。

### Slice2 R03：shutdown 未取消业务 job，会继续派生工作
位置：`src/mcp/server.ts:80`、`src/cli.ts:152`、`src/providers/cli/base.ts:42`、`:180`、`src/mcp/jobs.ts:213`。
复现：关闭 MCP stdin / SIGINT / SIGTERM 后，job 继续进入 summarize 并在关闭后 ~3 秒又启动一个 CLI；
挂起的 --version 预检进程（未注册到 liveChildren）也残留。
改法：JobManager 提供关闭/取消接口并拒绝新 job；**把 AbortSignal 贯穿预检、chat、重试和配额等待**；
关闭后禁止进入后续阶段或再 spawn；server 等待异步 shutdown，在有限期限内终止并等待**全部受管进程树**
（含预检进程，必须注册）；不能只调一次全局 kill 就 process.exit。

### N01（新 P1）：有 corrected_summary 时，核验问题没有传给决策者
位置：`src/deliberation/protocol.ts:263`、`:287`。
复现：verifier 返回 `{"passed":false,"issues":["BLOCKING-ISSUE-ONLY-IN-ISSUES"],"corrected_summary":"CORRECTED-SUMMARY"}`，
decider 收到的请求只有"核验状态：failed + CORRECTED-SUMMARY"，issues 丢失。
改法：决策请求**始终携带结构化**的 verification.status、issues、corrected_summary，保留必要原文依据；
不能以修正总结替换问题清单。加唯一标记断言：decider 必须能看到并处理 issues。

## P2（6 个，顺手修）

### Slice1 R15：内核入口和 CLI 参数绕过校验
`src/deliberation/protocol.ts:82`、`src/config/loader.ts:44`、`src/cli.ts:46`。
改法：公开 deliberate 入口在 provider 构造/预检前做完整运行时校验（版本、结构、transport、角色、数值）；
CLI `--rounds` 用完整字符串整数校验（拒绝 `2junk`/`1.9`/`2e2`），再做 1..10 边界检查，不用 parseInt 前缀成功。

### Slice1 R18：/models 403 被误判为不能聊天
`src/providers/api/openai-compatible.ts:66`。`/models` 403（无枚举权限）但 chat 正常时，不应判 unavailable。
改法：枚举 403 只记"枚举不可用、聊天未验证"，让正常 chat 路径尝试/降级；区分凭证失效与发现接口权限不足。

### Slice1 R20：缺失/非法行动字段被包装为正常清单
`src/deliberation/output.ts:101`、`:127`、`src/deliberation/protocol.ts:228`。
改法：只有显式合法数组（含 `[]`）算解析成功；`undefined/null`、缺字段、非法 detail/verification 报字段级错误；
超 50 项明确报错不静默截尾；解析成功状态传回各阶段并影响总状态。

### Slice2 R04：非法 ID 通过报文校验
`src/mcp/server.ts:54`、`:95`。`id: null` 被静默当通知，`id: 1.5` 被接受。
改法：按 ID 属性是否存在区分通知；显式 null、非整数、非有限数值返回 Invalid Request；
补实际传输测试。

### Slice2 R06：status 工具未验证字符串契约
`src/cli.ts:145`、`src/mcp/server.ts:144`。`job_id: ["真实ID"]` 因 String() 强制转换而查成功。
改法：deliberation_status 要求**非空字符串** job_id，移除 String 转换，对 null/数组/数字/对象报参数错误。

### N02（新 P2）：CLI provider 临时目录没有回收
`src/providers/cli/base.ts:81`、`src/mcp/jobs.ts:185`。每个 CLI provider 的独立 cwd 在结束后残留，
MCP 长期运行会积累。
改法：记录目录所有权，给 provider 加资源释放接口，在成功/blocked/异常/shutdown 的 finally 中、
子进程退出后清理**自己创建**的目录（不删显式传入的 cwd）。加回归测试验证目录数恢复基线。

## 要求
- 每个修复加回归测试（报告里的复现步骤即用例）。
- `vitest run` 全量通过，`./node_modules/.bin/tsc` 零错误，`npm run build` 后 dist 一起提交。
- commit 用 conventional commits，可拆 2-3 个；`git push origin feature/slice12-r2-fixes`。
- 完工后一句话/项说明修法 + 最终测试结果。不要写评审报告。
