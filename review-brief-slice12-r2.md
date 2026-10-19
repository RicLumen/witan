# Code Review（补做）：witan slice1/slice2 修复的第二轮复核

## 背景
这是欠账补做：slice1（辩论内核）和 slice2（MCP server）第一轮评审的问题都已修完并回归，
但当时没有做第二轮复核。现在补上。

- 第一轮报告 slice1：`/home/hatch/workspace/witan/REVIEW.md`（20 项：11 P1 + 9 P2）
- 第一轮报告 slice2：`/home/hatch/workspace/witan/REVIEW-MCP.md`（7 项：3 P1 + 4 P2）
- 当前分支：`main`（已含 v0.3.0）。注意：之后 v2 的开发动过共享文件
  （`src/cli.ts`、`src/mcp/jobs.ts` 加了 protocol 参数、`src/config/`、`src/providers/mock.ts`），
  复核时要覆盖这些改动是否给 slice1/2 带来回归。

## 评审范围
- slice1：`src/deliberation/`（protocol.ts、prompts.ts、output.ts、scheduler.ts）、
  `src/providers/`、`src/config/`、`src/utils/`、`src/cli.ts` 的 deliberate 相关部分
- slice2：`src/mcp/`（server.ts、jobs.ts）、`src/cli.ts` 的 mcp 命令
- 不评审 `src/consensus/`（那是 v2，已单独走过四轮评审）

## 评审任务
1. **逐项复核第一轮的 27 个问题**：对照两份报告中每项的"位置/复现"，
   判断修复是否真的关闭了问题。只看报告说修了是不够的，要按复现步骤验证。
2. **回归检查**：修复本身及之后 v2 的共享文件改动，是否引入新问题
   （特别关注：MCP job 生命周期、跨任务配额、provider 降级、CLI 参数校验）。
3. 运行 `vitest run` 全量测试（应通过）和 `./node_modules/.bin/tsc` 确认基线。
4. 不要纠结命名、注释风格等小问题；不要把"执行器/TUI 没实现"当问题（那是明确 deferred 的）。

## 输出
写到 `/home/hatch/workspace/witan/REVIEW-SLICE12-R2.md`：
- 第一轮 27 项每项一句话结论（通过 / 未通过 + 原因），按原编号（slice1 的 20 项、slice2 的 R01～R07）。
- 未通过的按 P1/P2 分级，给文件:行号、复现方法和具体修复建议。
- 新发现的问题单独列出，同样分级。
- 最后总体结论：slice1/slice2 的代码是否达到可长期维护的质量（是/否 + 一句话）。

直接开始，不要问澄清问题。先读两份第一轮报告，再读代码。
