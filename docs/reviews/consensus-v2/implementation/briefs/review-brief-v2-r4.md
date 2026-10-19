# Code Review 第四轮：确认 R-04/R-08/R-10/R-11 已关闭

## 背景
- 第三轮复核报告：`/home/hatch/workspace/witan/REVIEW-CONSENSUS-V2-R3.md`
  （8 项中 4 项通过 R-06/R-13/R-17/R-22；4 项未通过 R-04/R-08/R-10/R-11，均为 P1）。
- 本次修复：`feature/consensus-v2` 分支，`4f0c3ff`（`fix(consensus): close dissent and risk lifecycle gaps`）
  + `27a64e6`（docs: restore R2 report），已 push。基线：`7f06d0f`。
- 设计文档（唯一协议依据）：`docs/consensus-v2.md`。v1（`src/deliberation/`）未动。
- 已知限制（本轮不评审）：R-01/R-05/R-07/R-14/R-16/R-19（架构级）、P2 的 R-03/R-24。

## 评审任务
只复核 R-04、R-08、R-10、R-11。对照第三轮报告中每项的"复现"步骤，判断是否已关闭：

- **R-04**：E=5，A/B/C top1=3/1/1，A、C 入围，K=2，decider 选 C——B（1 票 ≥ 0.7×1）是否已进入证据超集、required_dissent_ids 和终态校验？缺 B 回应是否 blocked(validation_failed)？完整回应后是否 completed？
- **R-08**：初稿 handling 关联 a-02 → critic 列 unresolved → 修正稿删 a-02、新 handling 关联 ghost-action 被拒——旧 handling 是否已失效、风险是否保持 open？linked_actions=[123] 或对象是否被拒绝而非静默归一化？
- **R-10**：`{"verdict":"pass","blocking_unresolved":["r-ghost"],"new_risks":[]}` 在三个审查入口是否都被判无效？非法引用是否不再产生 mitigated / peer_review=ok？
- **R-11**：无 risk_refs 的全局 blocker（如共用数据库宕机）是否不再被自动 rejected？`risk_accept_authority=decider` 时唯一方向 blocker 的书面接受路径是否可达（含 M=1）？

验证：运行 `vitest run`（应 118 通过）确认无回归。可用脚本化 mock 写探针复现，不调用外部模型。

## 输出
写到 `/home/hatch/workspace/witan/REVIEW-CONSENSUS-V2-R4.md`：
- R-04/R-08/R-10/R-11 每项一句话结论（通过 / 未通过 + 原因）。
- 未通过的给文件:行号和具体改法。
- 总体结论：4 个 P1 是否已关闭到可合并进 `release/v0.3` 的程度（是/否 + 一句话）。

直接开始，不要问澄清问题。先读第三轮报告，再看 diff（`git diff 7f06d0f..4f0c3ff -- src/`）。
