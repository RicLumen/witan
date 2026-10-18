# witan v2 第三轮：8 个 bug 修复复核

复核对象：`feature/consensus-v2`，HEAD `7f06d0ff227e986b0590448ddf043b98a751a448`；先读取第二轮报告，再检查 `git diff ff41cc5..7f06d0f -- src/`，唯一协议依据为 `docs/consensus-v2.md`。本轮仅复核指定的 8 项及其直接回归，不以已列明的架构级/P2 已知限制作为否决依据；未修改业务实现。

**结果：4 项通过，4 项未通过（均为 P1）。**

验证：`npm test`（实际执行 `vitest run`）**93/93 通过**，`npm run build -- --noEmit` 通过；另执行 **30 组本地协议探针及 1 组批评者选择检查**，均使用脚本化 mock，无外部模型调用。测试通过不代表下述残留路径已关闭。

## 逐项一句话结论

| 编号 | 结论 |
|---|---|
| R-04 | **未通过（P1）**：原来的低票胜者误阻塞变成遗漏受保护异议——初投未入围的方向被排除在证据、required 集合及终态校验之外。 |
| R-06 | **通过**：Phase 4 出局的合并方向按方向合计计票，A/B 各 1 票能以 2 票进入受保护异议集合，不再按成员最大值 1 票遗漏。 |
| R-08 | **未通过（P1）**：首次非法行动关联已拒绝，三处审查也都能看到 handling，但修正后仍可沿用指向已删除行动的旧处理证据并关闭 blocker。 |
| R-10 | **未通过（P1）**：三个入口均已拒绝缺 verdict 的原复现，但共用校验器仍不验证风险引用，含不存在风险 ID 的审查仍能满足 require_peer_review。 |
| R-11 | **未通过（P1）**：显式引用及相同 risk_key 的风险已保留进快照，但仅由落选方案提出、尚未被引用的全局 blocker 仍被自动拒绝，且第二轮指出的书面接受入口仍不可达。 |
| R-13 | **通过**：候补实际走独立 substitute 类，两层上限均覆盖 `(2−1)×2×R×Mworst`，三方向的正常审查不再被候补挤占。 |
| R-17 | **通过**：补位结束后统一构建方向，成员/映射/作者集合一致；新增灰区对保守 uncertain，不再触发第二批调用超额。 |
| R-22 | **通过**：每位 voter 的方向分已取成员 max，X=9/1、Y=3/3 时正确选择 Y，未评价者及完整作者集合排除逻辑保持有效。 |

## P1：仍需修复

### R-04：初投未入围的方向被整个漏掉（本次引入的回归）

位置：`src/consensus/protocol.ts:1552`、`:1556`、`:1705`、`:2095`。

复现沿用第二轮票型：E=5，A/B/C 的 top1=3/1/1，次分使 A、C 入围，K=2，decider 选择 C；B 的 1 票 ≥ `0.7×1`，必须回应。探针中 Phase 2 确认只选了 `p-01/p-03`，但 prompt 没有 B 的证据，`required_dissent_ids` 只有 A；只回应 A 即得到 **completed/unanimous**，最终 dissent 不含 B。原误阻塞消失的原因是删除了约束，合法回应所需证据并没有补齐。

原因：`directions` 只包含初选及实际补位生成的方向，`filteredDirs = directions.filter(!viable)` 仅包含 Phase 4 出局者；初投被过滤的 `ranked` 项不在其中，终态再次只遍历 `directions`，无法兜底。

**改法**：Phase 3 结束后建立完整候选目录：现有合并方向，加上尚未映射的 ranked 单成员 filtered 方向；后者只用于异议，不能因此进入精修或复活。固定映射后统一调用 `aggregateBallots`，从同一目录生成 filtered、证据超集、选后 required 和终态 required。保留当前按最低可能胜者票数提供证据、排除胜者的规则。新增两条明确断言：此票型缺 B 回应必须 `blocked(validation_failed)`；使用 prompt 中真实 B 引用完整回应后必须 completed。

### R-08：拒绝新 handling 后，旧草案证据仍可关闭风险

位置：`src/consensus/protocol.ts:368`、`:377`、`:1442`、`:1445`、`:1491`。

已关闭：第一次提交 `linked_actions:["ghost-action"]` 不再写入 handling，blocker 保持 open；Phase 4 初审、修正复核、Phase 6 修订复核均能读到 handling、关联行动及草案哈希，合法 Phase 6 修订可完成重确认。

残留复现：初稿对 blocker 提交有效处理，关联 `a-02`；critic 明确将该风险列为 unresolved；修正稿删除 `a-02`，新处理关联 `ghost-action`，被本次新增检查拒绝；旧 handling/linked_actions 却留在 RiskRecord。复核 prompt 已出现 `a-02（未知行动）`，只要复核返回 pass，`:1491` 仍凭旧 handling 将其 mitigated，最终 **completed/unanimous**。草案哈希目前只进入材料和日志，没有使旧证据失效。此外，`linked_actions:[123]` 或对象也被静默归一化为空数组，处理照样生效。

**改法**：`linked_actions` 若提供，先要求为全部元素均为合法行动 ID 的字符串数组，任一类型/引用非法即拒绝整项，禁止 filter 掉非法元素。替换草案时，使被删除或改变的关联行动所支持的旧 handling 失效；将处理/审查记录绑定所审草案版本，失效项保持或恢复 open，取得当前版本的有效 handling 和独立复核后才能关闭。在所有 mitigated 转换前核验该处理的关联行动仍属于当前草案。回归断言应验证风险状态及最终结果，不能只检查 REJECTED 日志。

### R-10：所谓严格校验未覆盖 blocking_unresolved 的引用有效性

位置：`src/consensus/protocol.ts:129`、`:140`、`:1370`、`:1401`、`:1470`、`:1963`。

已关闭：三个审查入口返回 `{"new_risks":[]}` 均被判无效，不能再作为成功审查；非法数组类型及非法新增风险严重性也会被拒绝。

残留复现：配置 `require_peer_review=true`，初审返回 `{"verdict":"pass","blocking_unresolved":["r-ghost"],"new_risks":[]}`；该审查仍被接受，`phase4_viable.peer_review=ok`，没有调用候补，并完成 unanimous。初审只事后写一条未知引用错误；修正复核、Phase 6 修订复核连这条检查都没有。同一非法引用响应在后两个入口可把有 handling 的真实 blocker 置为 mitigated 并 completed，探针均已确认。

**改法**：向共用 `validateCriticOutput` 传入本次审查风险材料的 ID 集合，验证每个 unresolved ID 存在、属于所审风险范围且为 blocker；任何非法引用使整份响应无效。只有验证通过后才登记新增风险、关闭既有风险或标记 peer_review=ok；Phase 4 两个入口进入现有有界候补，Phase 6 无有效复核则保持 blocked。补齐三个入口的非法引用回归，断言未产生 mitigated、未记成功审查。

### R-11：缺少显式引用不构成“不适用”证据，接受入口也仍缺失

位置：`src/consensus/protocol.ts:1764`、`:1770`、`:1778`；接受入口相关为 `:1501`、`:1526`、`:1573`、`:1671`。

已关闭原显式引用路径：落选 B 的 blocker `r-p-02-1` 被最终行动 risk_refs 引用时，M=1、M>1 两条路径均保持 open，确认 prompt 包含它，终态因未处理 blocker 阻塞；同 risk_key 路径也会保留。确实只影响落选 B 专用组件的风险仍可拒绝，未引起整场误阻塞。

仍有两条未关闭路径：

1. **全局风险仍可被静默关闭**：题目明确全部方案共用数据库，B 唯一提出“所有方向共用的数据库已经宕机，所有行动均无法执行”的 blocker；A 的行动仍访问该数据库，但未写 risk_refs，A 自身没有同 risk_key 风险。host 将 B 风险 rejected，确认材料不含该风险，最终 **completed/unanimous**。未入选、未引用、无相同 key 只能说明未被关联，不能证明其不适用于已选行动；此处违反 §5 风险闭环及 §6 低票 blocker 处理要求。
2. **第二轮已报的接受入口未修**：`risk_accept_authority=decider` 时，唯一受支持方向的 blocker 修正后仍 open，先在 Phase 4 被淘汰并返回 no_candidates，根本到不了 Phase 5 的 risk_decisions；M=1 本身也跳过该入口。探针已确认不会发出任何接受请求，配置指定的合法书面接受路径仍被阻断。

**改法**：将显式引用/相同 key 保留为适用的充分条件，移除“三项均否就自动 rejected”的默认分支；对其余 blocker 必须依据完整风险文本、共享约束和已选行动取得明确不适用证据，或取得有理由的合法风险处置，未证明时保持 open。把配置指定的书面接受接到最终淘汰前的有界处置步骤；M=1 同样执行，待批准期间不可执行，批准后记录 accepted/actor/decided_by 再计算可行性并组包确认。回归分别覆盖无 risk_refs 的全局 blocker、方向专属无关 blocker、唯一方向的合法书面接受。

## 回归检查补充

- R-13 的三方向探针实际发出 3 次正常 critic + 1 次 substitute 并 completed；进一步让每方向初审及修正复核的首选都失败，实际为 critic=3、fixReview4=3、substitute=6，仍 completed，准入与调用计数上限一致；真实抛错后候补成功路径也通过。
- R-17 的 A/B/C 等价补位后，direction_built 的 members 为三人，co_authors 包含其余两人，最终独立支持为 false 并 deadlock；初始灰区合并后补位再遇灰区，只调用 1 次 gray，补位记 uncertain，保留两个方向并正常完成。
- R-08 的 Phase 6 正常修订复核确实收到新 handling、关联行动正文和草案版本，实际执行 6 张确认票（3 人 × 2 轮）后 completed；其未通过结论针对上述无效旧证据残留，不再重复报告“Phase 6 漏 handling”。
- `src/deliberation/` 在指定 commit 区间无 diff。未对用户排除的已知限制重新评审。

复现材料：`/tmp/witan-r3-probes.mts`、`/tmp/witan-r3-probes.json`、`/tmp/witan-r3-probes-summary.jsonl`；在仓库根目录运行 `node --import tsx /tmp/witan-r3-probes.mts` 可重现，脚本含状态、关键风险和调用计数断言。

## 总体结论

**否，8 个 bug 尚未关闭到可合并进 `release/v0.3` 的程度：R-04/R-08/R-10/R-11 仍存在 P1 正确性缺陷，即使将本轮范围外的已知限制全部排除，仍不应合并。**
