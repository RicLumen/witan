# 任务：直接修复 witan v2 的 4 个 P1 bug（用户已授权你改代码，不只是评审）

## 背景
- 分支：`feature/consensus-v2`（先 `git checkout feature/consensus-v2 && git pull`），HEAD `7f06d0f`。
- 第三轮复核报告：`/home/hatch/workspace/witan/REVIEW-CONSENSUS-V2-R3.md`——4 项通过（R-06/R-13/R-17/R-22），4 项未通过（R-04/R-08/R-10/R-11，均为 P1）。
- 设计文档（唯一协议依据）：`docs/consensus-v2.md`。v1（`src/deliberation/`）不要动。
- 你的任务是**写代码修复**这 4 个 bug，不是写评审报告。修完跑测试、提交、push。

## 4 个 bug 及改法（来自复核报告，按此执行）

### R-04：初投未入围的方向被整个漏掉（上一轮修复引入的回归）
位置：`src/consensus/protocol.ts:1552`、`:1556`、`:1705`、`:2095`。
复现：E=5，A/B/C 的 top1=3/1/1，次分使 A、C 入围，K=2，decider 选择 C；B 的 1 票 ≥ 0.7×1，必须回应。但 prompt 没有 B 的证据，`required_dissent_ids` 只有 A；只回应 A 即得到 completed/unanimous，dissent 不含 B。
原因：`directions` 只含初选及实际补位生成的方向，`filteredDirs` 只含 Phase 4 出局者；初投被过滤的 ranked 项不在其中，终态只遍历 `directions`，无法兜底。
改法：Phase 3 结束后建立完整候选目录——现有合并方向，加上尚未映射的 ranked 单成员 filtered 方向（后者**只用于异议**，不能进入精修或复活）。固定映射后统一调用 `aggregateBallots`，从同一目录生成 filtered、证据超集、选后 required 和终态 required。保留当前"按最低可能胜者票数提供证据、排除胜者"的规则。新增两条断言：此票型缺 B 回应必须 `blocked(validation_failed)`；用 prompt 中真实 B 引用完整回应后必须 completed。

### R-08：拒绝新 handling 后，旧草案证据仍可关闭风险
位置：`src/consensus/protocol.ts:368`、`:377`、`:1442`、`:1445`、`:1491`。
复现：初稿对 blocker 提交有效处理关联 `a-02`；critic 将该风险列为 unresolved；修正稿删除 `a-02`，新处理关联 `ghost-action` 被拒绝；但旧 handling/linked_actions 留在 RiskRecord，复核返回 pass 后仍凭旧 handling 将其 mitigated，最终 completed/unanimous。
改法：`linked_actions` 若提供，先要求为**全部元素均为合法行动 ID 的字符串数组**，任一类型/引用非法即拒绝整项，**禁止 filter 掉非法元素**（`linked_actions:[123]` 或对象也不能静默归一化）。替换草案时，使被删除或改变的关联行动所支持的旧 handling 失效；处理/审查记录绑定所审草案版本，失效项保持或恢复 open；取得当前版本的有效 handling 和独立复核后才能关闭。所有 mitigated 转换前核验该处理的关联行动仍属于当前草案。回归断言验证风险状态及最终结果，不能只检查日志。

### R-10：共用校验器不验证 blocking_unresolved 的引用有效性
位置：`src/consensus/protocol.ts:129`、`:140`、`:1370`、`:1401`、`:1470`、`:1963`。
复现：`require_peer_review=true`，初审返回 `{"verdict":"pass","blocking_unresolved":["r-ghost"],"new_risks":[]}` 仍被接受，`peer_review=ok`，完成 unanimous；后两个入口甚至能把有 handling 的真实 blocker 置为 mitigated。
改法：向共用 `validateCriticOutput` 传入本次审查风险材料的 ID 集合，验证每个 unresolved ID **存在、属于所审风险范围、且为 blocker**；任何非法引用使整份响应无效。只有验证通过后才登记新增风险、关闭既有风险或标记 peer_review=ok；Phase 4 两个入口进入现有有界候补，Phase 6 无有效复核则保持 blocked。补齐三个入口的非法引用回归测试，断言未产生 mitigated、未记成功审查。

### R-11：缺少显式引用不构成"不适用"证据；书面接受入口不可达
位置：`src/consensus/protocol.ts:1764`、`:1770`、`:1778`；接受入口 `:1501`、`:1526`、`:1573`、`:1671`。
复现 1（全局风险被静默关闭）：全部方案共用数据库，落选 B 提出"所有方向共用的数据库已经宕机，所有行动均无法执行"的 blocker；A 的行动访问该数据库但未写 risk_refs，A 自身无同 risk_key 风险；host 将 B 风险 rejected，确认材料不含该风险，最终 completed/unanimous。违反 §5 风险闭环及 §6 低票 blocker 处理要求。
复现 2（接受入口不可达）：`risk_accept_authority=decider` 时，唯一受支持方向的 blocker 修正后仍 open，在 Phase 4 被淘汰返回 no_candidates，到不了 Phase 5 的 risk_decisions；M=1 也跳过该入口。
改法：显式引用/相同 key 保留为"适用"的充分条件，**移除"三项均否就自动 rejected"的默认分支**；其余 blocker 必须依据完整风险文本、共享约束和已选行动取得明确不适用证据，或取得有理由的合法风险处置，**未证明时保持 open**。把配置指定的书面接受接到最终淘汰前的有界处置步骤；M=1 同样执行；待批准期间不可执行，批准后记录 accepted/actor/decided_by 再计算可行性并组包确认。回归分别覆盖：无 risk_refs 的全局 blocker、方向专属无关 blocker、唯一方向的合法书面接受。

## 要求
- 每个修复加回归测试（上面的复现步骤即测试用例），进 `src/consensus-fixes.test.ts`。
- `vitest run` 全量通过，`./node_modules/.bin/tsc` 零错误，`npm run build` 后 dist 一起提交。
- commit：conventional commits（如 `fix(consensus): ...`），可拆 1-2 个 commit；`git push origin feature/consensus-v2`。
- 不要动 `src/deliberation/`（v1）、已发布的 tag、main 分支。
- 完工后用一句话/项说明 4 个 bug 的修法 + 最终测试结果。不要写评审报告。
