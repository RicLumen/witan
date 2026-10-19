# Code Review 第二轮：witan v2 实现的 review 修复复核

## 背景
第一轮评审报告：`/home/hatch/workspace/witan/REVIEW-CONSENSUS-V2-IMPL.md`
（22 个 P1：R-01～R-22，3 个 P2：R-23～R-25，结论"暂不可合并"）。
实现者已在 `feature/consensus-v2` 分支上修复全部 25 项，3 个 commit：
- `17832a8` fix(consensus): close R-01..R-19,R-21,R-22 review gaps
- `2a46af4` feat(mcp): native v2 results with protocol discriminator; 31 review regression tests
- `ff41cc5` build: dist for review fixes (v2 protocol)

设计文档（唯一协议依据）：`docs/consensus-v2.md`。v1（`src/deliberation/`）未动。

## 评审任务
1. **逐项复核 R-01～R-25 的修复**：每个修复是否真的堵住了报告里描述的复现路径？
   对照第一轮报告中的"复现"步骤，判断修复后该复现是否不再成立。
   特别关注：R-01（TokenBudget 两层预留/usage 缺失按上界计）、R-05（引用表 validateDissentRefs）、
   R-08/R-09（风险 schema 统一、blocking_unresolved 永不关闭）、R-14（FinalPackageSnapshot 不可变哈希）、
   R-19（AuditLedger 哈希链）、R-20（MCP 原生 v2 结果）。
2. **回归检查**：修复是否引入新问题——过度阻塞合法路径（false positive）、破坏原有 55 个测试覆盖的行为、
   与 `docs/consensus-v2.md` 的新矛盾。运行 `vitest run`（应 86 通过）和 `tsc` 验证。
3. **实现者标注的两处裁量**（见其完工报告）：
   a. R-11 host 代处置非入选方向无关风险（actor='host'）——是否符合"有权限的主体"？
   b. 预算默认 200000 与实测上界 181,290——默认值是否合理？
4. 不要重复第一轮已关闭且修复确认无误的问题；不要纠结风格。

## 输出
写到 `/home/hatch/workspace/witan/REVIEW-CONSENSUS-V2-R2.md`：
- 格式：R-01～R-25 每项一句话结论（通过 / 未通过 + 原因）。
- 未通过的按 P1/P2 分级，给文件:行号和具体修复建议。
- 最后总体结论：是否可合并进 `release/v0.3`（是/否 + 一句话）。

直接开始，不要问澄清问题。先读第一轮报告和设计文档，再看 diff（`git diff de6433d..feature/consensus-v2 -- src/`）。
