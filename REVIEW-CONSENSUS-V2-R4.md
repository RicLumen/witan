# witan v2 第四轮：R-04/R-08/R-10/R-11 修复复核

复核对象：`feature/consensus-v2`，修复提交 `4f0c3ff7470866b38dbe3909b5c60144ea1ec493`，当前 HEAD `27a64e6a9e6d288d48c8876bdd4f30dc2a98ea46`（仅恢复 R2 报告），基线 `7f06d0ff227e986b0590448ddf043b98a751a448`。先读取 `REVIEW-CONSENSUS-V2-R3.md`，再检查 `git diff 7f06d0f..4f0c3ff -- src/`，唯一协议依据为 `docs/consensus-v2.md`。

本轮仅复核指定四项及其直接回归，按请求排除已知架构级/P2 限制；未修改业务实现，指定提交区间的 `src/deliberation/` 无变更。

**结果：4 项通过，未发现这四项仍有未关闭的 P1。**

| 编号 | 一句话结论 |
|---|---|
| R-04 | **通过**：E=5、A/B/C top1=3/1/1、A/C 入围且选择 C 时，初投落选 B 已进入证据超集、选后 required 集合及终态校验，缺 B 回应得到 `blocked(validation_failed)`，使用真实引用完整回应 A/B 后得到 `completed/unanimous`。 |
| R-08 | **通过**：修正稿删除或改变 a-02 后旧 handling 失效，关联 ghost-action 的新处理被拒且 blocker 保持 open，`linked_actions=[123]`、对象及混合非法元素均整项拒绝，不再静默归一化后关闭风险。 |
| R-10 | **通过**：`{"verdict":"pass","blocking_unresolved":["r-ghost"],"new_risks":[]}` 在初审、修正复核和 Phase 6 修订复核均被整份判无效，非法响应不会产生风险缓解或成功审查记录，Phase 4 的候补也无法借同一非法响应取得 `peer_review=ok`。 |
| R-11 | **通过**：无 risk_refs、无相同 risk_key 的落选方向全局 blocker 默认保持 open 并进入确认及终态校验，方向专属风险须有明确书面不适用证据才能 rejected，`risk_accept_authority=decider` 的书面接受已可在淘汰前到达且覆盖唯一受支持方向的 M=1 路径。 |

复现与实现证据：

- **R-04**：完整候选目录补入尚未映射的 ranked 项，仅供异议使用；探针确认精修仍只有 A/C 两个方向，B 为 `d-03`，选择 C 后 `required=["d-01","d-03"]`，B 的引用实际出现在 prompt 中；终态也从同一目录重算覆盖要求（[候选目录](/home/hatch/workspace/witan/src/consensus/protocol.ts:1349)、[证据构建](/home/hatch/workspace/witan/src/consensus/protocol.ts:1712)、[选后校验](/home/hatch/workspace/witan/src/consensus/protocol.ts:1839)、[终态校验](/home/hatch/workspace/witan/src/consensus/protocol.ts:2244)）。
- **R-08**：原复现的风险最终为 `open`，旧 handling/linked_actions 已清除且无 `mitigated` 转换；合法替代处理和未变关联行动经有效复核仍能完成；最终组包或 Phase 6 修订删掉先前保护行动时，已有缓解状态会恢复 open 并阻止执行（[严格行动关联](/home/hatch/workspace/witan/src/consensus/protocol.ts:386)、[换稿失效](/home/hatch/workspace/witan/src/consensus/protocol.ts:404)、[当前版本缓解检查](/home/hatch/workspace/witan/src/consensus/protocol.ts:451)、[终态兜底](/home/hatch/workspace/witan/src/consensus/protocol.ts:2234)）。
- **R-10**：共用校验器要求 unresolved 引用属于本次审查材料且严重性为 blocker；初审和修正复核的非法响应耗尽有界候补后得到 `blocked(no_candidates)`，Phase 6 非法复核得到 `blocked(provider_failure)`，真实 blocker 均未被该响应置为 mitigated；118 项测试还覆盖越界引用、非 blocker 引用及非法响应中的新增风险不登记（[共用校验](/home/hatch/workspace/witan/src/consensus/protocol.ts:139)、[三个入口之一](/home/hatch/workspace/witan/src/consensus/protocol.ts:1525)、[修正复核](/home/hatch/workspace/witan/src/consensus/protocol.ts:1619)、[Phase 6 复核](/home/hatch/workspace/witan/src/consensus/protocol.ts:2106)）。
- **R-11**：K=1/2 下，共用数据库宕机风险在没有合法处置时均保持 open、出现在全部确认材料中，最终 `blocked(validation_failed)`；只写“未入选且未引用”而缺少 evidence 的 rejected 无效；唯一受支持方向的书面 accepted 发生在 `phase4_viable` 和最终快照之前，记录 `actor/decided_by=decider`、草案哈希及理由，随后组包确认并 `completed/unanimous`，空理由或未批准则不能关闭风险（[书面处置校验](/home/hatch/workspace/witan/src/consensus/protocol.ts:465)、[处置入口](/home/hatch/workspace/witan/src/consensus/protocol.ts:1399)、[淘汰前调用](/home/hatch/workspace/witan/src/consensus/protocol.ts:1654)、[最终包处置与完整台账](/home/hatch/workspace/witan/src/consensus/protocol.ts:1926)）。

验证结果：`npm test -- --reporter=default --reporter=json --outputFile=/tmp/witan-r4-vitest.json`（实际执行 `vitest run`）**118/118 通过，4/4 测试文件通过**；`npm run build -- --noEmit` 通过；独立脚本化 mock 探针 **30/30 通过**，未调用外部模型。

探针复现命令：在仓库根目录执行 `node --import tsx /tmp/witan-r4-probes.mts`；完整结果及调用材料保存在 `/tmp/witan-r4-probes.json`，逐项摘要保存在 `/tmp/witan-r4-probes-summary.jsonl`，Vitest 结果保存在 `/tmp/witan-r4-vitest.json`。

**总体结论：是，R-04/R-08/R-10/R-11 这 4 个 P1 已关闭到可合并进 `release/v0.3` 的程度，指定复现与直接回归均通过。**
