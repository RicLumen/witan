# Code Review 第三轮：witan v2 第二轮复核 8 个 bug 的修复复核

## 背景
- 第二轮复核报告：`/home/hatch/workspace/witan/REVIEW-CONSENSUS-V2-R2.md`
  （25 项中 9 项通过，16 项未通过；其中 8 个明确的正确性 bug 派修，架构级的 R-01/R-05/R-07/R-14/R-16/R-19 及 P2 的 R-03/R-24 记为已知限制，本轮不碰）。
- 本次修复 commit：`7f06d0f`（`fix(consensus): close R2 round-3 bugs R-04/06/08/10/11/13/17/22`），在 `feature/consensus-v2` 分支，已 push。
- 设计文档（唯一协议依据）：`docs/consensus-v2.md`。v1（`src/deliberation/`）未动。

## 评审任务
1. **逐项复核 8 个修复**（R-04、R-06、R-08、R-10、R-11、R-13、R-17、R-22）：
   对照第二轮报告中每项的"复现"步骤，判断修复后该复现是否不再成立。
   注意实现者报告的细节：
   - R-08：Phase 6 修订复核之前漏了风险证据，本轮补上（`riskTextFull` 提升到函数作用域，三处共用）。
   - R-11：适用性评估——被最终行动显式 risk_refs 引用、或与已选方向风险 risk_key 语义重合的风险保留（`applicableExtraIds` 纳入快照），仅"来源未入选+未被引用+语义无重合"才附理由 rejected。
   - R-13：候补走独立有界 `substitute` 类（cap=(2-1)×2×R×Mworst），不挤占正常额度。
   - R-17：补位与初选共用增量去重后统一构建方向；补位不触发新灰区批次（新增不确定对按保守 uncertain 处理）。
   - R-22：`selectCritic` 按每位 voter 对成员评分的 max 得出方向真实评分（与 `aggregateBallots` 口径一致）。
2. **回归检查**：修复是否引入新的误阻塞（false positive）或破坏已有行为。运行 `vitest run`（应 93 通过）验证。
3. 不要重审架构级已知限制项；不要纠结风格。

## 输出
写到 `/home/hatch/workspace/witan/REVIEW-CONSENSUS-V2-R3.md`：
- R-04/R-06/R-08/R-10/R-11/R-13/R-17/R-22 每项一句话结论（通过 / 未通过 + 原因）。
- 未通过的按 P1/P2 分级，给文件:行号和具体修复建议（要具体到可执行的改法）。
- 最后总体结论：8 个 bug 是否已关闭到可合并进 `release/v0.3` 的程度（是/否 + 一句话）。

直接开始，不要问澄清问题。先读第二轮报告，再看 diff（`git diff ff41cc5..7f06d0f -- src/`）。
