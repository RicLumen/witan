# witan v2 实现修复复核（第二轮）

复核对象：`feature/consensus-v2`，HEAD `ff41cc5`（包含 `17832a8`、`2a46af4`）；对照 `REVIEW-CONSENSUS-V2-IMPL.md` 的复现路径，唯一协议依据为 `docs/consensus-v2.md`，检查差异为 `git diff de6433d..feature/consensus-v2 -- src/`。

验证：`npm test -- --no-file-parallelism`（`vitest run`）**86/86 通过**，覆盖原有 55 项及新增 31 项；`npm run build -- --noEmit`（`tsc --noEmit`）通过，`src/deliberation/` 无 diff；另执行 20 组本地探针（脚本化 provider、纯函数及 SDK 客户端替身），未调用外部模型，确认下述剩余问题及修复引入的误阻塞。

**结论：9 项通过，16 项未通过（13 项 P1、3 项 P2），暂不可合并。** “未通过”包含原问题只关闭一部分，以及修复引入的协议回归；已确认关闭的子路径不作为缺陷重复报告。

## R-01～R-25 逐项结论

| 编号 | 一句话结论 |
|---|---|
| R-01 | **未通过（P1）**：预算为 1 时已零调用阻塞，但真实输出上限、逐次传输重试预留及 usage 缺失全额结算仍未实现。 |
| R-02 | **通过**：CLI 的 sandboxed/未知工具能力被准入拒绝，现有 API transport 不提供模型工具，原只读 CLI 绕过路径已关闭。 |
| R-03 | **未通过（P2）**：弃权已不计入 Phase 2 quorum 且非法 reasons 被拒绝，但缺少 scores 或 scores 为数组的弃权票仍被当作合法票。 |
| R-04 | **未通过（P1）**：prompt 已明确要求 dissent，但选择低票胜者时仍缺少随后变为 required 的 filtered 方向证据，合法裁决会被误阻塞。 |
| R-05 | **未通过（P1）**：不存在/跨方向的引用已被拦截，但 proposal/risk 引用缺少作者校验，M=1 仍以错误票数和固定模板代替实际异议回应。 |
| R-06 | **未通过（P1）**：阈值已改用最终胜者票数，但被阻塞的合并方向仍取成员 top1 最大值而非方向合计，继续遗漏受保护异议。 |
| R-07 | **未通过（P1）**：短理由及完全无新 blocker 的推翻已被拒绝，但引用其他方向已经缓解的新 blocker 仍足以推翻初投超级多数。 |
| R-08 | **未通过（P1）**：草案/修正已统一 risk_handling，但非法行动关联仍生效，且批评者看不到 handling 证据就能关闭 blocker。 |
| R-09 | **通过**：修正复核的新增风险会登记并阻塞方向，原 blocking_unresolved 项在 verdict=pass 时也保持 open。 |
| R-10 | **未通过（P1）**：真实调用失败已有候补/阻塞处理，但只有 new_risks 空数组、没有 verdict 的非法审查仍被记为成功。 |
| R-11 | **未通过（P1）**：无关来源风险不再污染整场，但 host 仅凭来源未入选就拒绝风险，连最终行动显式引用的共享 blocker 也会被关闭。 |
| R-12 | **通过**：原有合并方向的独立支持与修订批评者均排除完整作者集合，非作者 decider 的合法确认也恢复计入。 |
| R-13 | **未通过（P1）**：原平票扩容和 Phase 4/6 修正额度冲突均已修好，但候补批评调用仍挤占正常 critic 配额并误阻塞整场。 |
| R-14 | **未通过（P1）**：所选来源风险正文及关键约束已进入快照哈希，但确认材料仍省略行动 risk_refs、风险关联及部分处置，未确认完整的哈希载荷。 |
| R-15 | **通过**：确认新增 major/minor 先进入独立台账并作为附注保留，不再改写正在计票的快照或制造末尾哈希不一致。 |
| R-16 | **未通过（P1）**：灰区已获得完整正文/结构，但缺少 diff_fields 的 same 仍可合并，embedding 长度策略也未在编码前落实且 strict 失败可继续完成。 |
| R-17 | **未通过（P1）**：补位虽经过判等，却未同步方向成员、映射及作者集合，并且新增灰区批次会被单次调用上限误阻塞。 |
| R-18 | **通过**：原报告的空行动、空文本/owner、重复 ID 及悬空风险引用均被共用行动校验拒绝，不能再产生空行动 completed。 |
| R-19 | **未通过（P1）**：已增加逐事件链及确认四元组，但可变事件数据会使链失效，原始输出/包快照等重放材料和终态后迟到审计仍不完整。 |
| R-20 | **通过**：Job 保存原生 resultV2，jobToResult 返回带协议判别的完整 v2_result，deadlock、等级、哈希、确认和审计不再被 v1 适配吞掉。 |
| R-21 | **通过**：A=0 或无独立支持时直接 deadlock/undecidable，不再请求无意义授权或误报 quorum 失败。 |
| R-22 | **未通过（P2）**：未评价者不再充当最低分，但合并方向的 critic 排序改取成员最低分，违反该方向取成员最高分的统一口径。 |
| R-23 | **通过**：原始字段类型、合并默认值后的阈值关系及预算正整数范围均受统一校验，原报告中的非法配置不能再通过。 |
| R-24 | **未通过（P2）**：MCP 已注入共享 ledger，但排队记账只包住一次 provider.chat，内部实际重试仍绕过 rpm/rpd 配额。 |
| R-25 | **通过**：结果已改为 status 判别 union，并通过构造器拒绝空 completed 和无原因 blocked，原非法终态组合受到约束。 |

## P1：必须修

### R-01：预算只约束启发式账面值，无法约束真实消费

位置：`src/consensus/metering.ts:29`、`:101`、`:120`、`:133`、`:247`、`:289`；`src/consensus/protocol.ts:558`；`src/providers/api/openai-compatible.ts:35`、`:46`。

- 复现：让无 usage 的 provider 返回 1,000,000 字符；适配层预留 1,501、返回完整文本、记录 outputTokens=250,000，却只结算 1,501 并标记 ok，声明的 T_upper 仅为 4,503，超限日志不阻止继续解析和执行。
- 重试替身首个请求抛 503、第二个成功：实际请求 2 次，预留/usage 各只有 1 条，真实 SDK 返回的 usage 也未传给 host；请求字段只有 model/messages，没有计费输出上限。
- `ceil(chars/4)` 对中文等输入不是上界；准入用 3,000 字符示例正文、400 字符摘要及占位行动包代替字段最大值，且 admit 只比较数值，没有保留可核销的 run 总承诺；固定重试因子 3 也未覆盖 OpenAI SDK 默认重试与外层 withRetry 的叠加。

建议：引入 v2 专用、可观测单次实际尝试接口，传入 transport 强制的计费输出上限，返回 usage，关闭隐藏 SDK 重试并由 host 逐次调度；使用可靠输入 token 计量/保守硬上限按完整请求清单计算 T_upper，并把 run 承诺与每次尝试预留关联核销；usage 缺失/不确定消费按完整预留计入，无法保证上限的 transport 拒绝准入，不能把越界消费截成账面上限。

### R-04：选择低票胜者时，prompt 无法满足最终校验

位置：`src/consensus/protocol.ts:1467`、`:1487`、`:1600`；`src/consensus/prompts.ts:169`。

复现：E=5，A/B/C 的 top1 为 3/1/1，次分使 A、C 入围；decider 合法选择 C 时，B 应达到 70% 线，但输入仍按 A 的 3 票构造 preRequired，完全没有 B 的证据引用，按 prompt 回答后被 `blocked(validation_failed)`，缺少 `p-02`；此外，prompt 的必答集合还包含最后被选中的方向，要求模型为自己的胜者写拒绝理由。

建议：选择前提供所有可能成为 required 的方向证据，分别说明“其他可行方向必须回应”和按实际选择计算的 filtered 阈值；host 选择后校验覆盖，不要求对胜者写 dissent，也不要求模型猜测未提供的引用。

### R-05：引用来源验证只覆盖 ballot，host 合成回应仍失真

位置：`src/consensus/protocol.ts:469`、`:490`、`:537`、`:1636`。

- 复现：bob 同时是 decider 和被否决方向 d-02 的作者，引用 `ev:d-02:field:goal` 仍 `completed/unanimous`；该方向已有他人 ballot reason，仍可无条件回退，host 也未要求至少一条他人的投票理由。
- M=1 复现：四人 A/B 各 2 票，平票裁决选 A、K=1，B 正是受保护异议；host 返回 completed，却写“初投 top1=0，未达 70% 受保护线”，仅复制第一条理由，没有根据实际淘汰/精修证据回应论点。

建议：为每类引用保存审计层真实作者及来源字段，统一校验其他模型、方向归属与回退条件，向 decider 提供可用的非自身理由；M=1 从真实计分/淘汰/风险处置证据产生回应，缺少处置依据则阻塞，不用固定模板替代回应。

### R-06：合并出局方向的 top1 仍被低估

位置：`src/consensus/protocol.ts:1433`、`:1602`、`:1973`。

复现：E=4，胜者 C 得 2 票，A、B 各 1 票且合并成一个 2 票方向，该方向在 Phase 4 出局；filteredTop1 用 `Math.max(1,1)=1`，终态又跳过 merged 成员，错误判其低于 `0.7×2=1.4`，最终 `completed/unanimous` 且 dissent 为空，实际 2 票方向应逐项回应。

建议：在固定 proposal→direction 映射上调用一次 aggregateBallots，所有 filtered、preRequired、最终校验读取同一份方向聚合；保存未入围单成员方向和已出局合并方向，禁止再从代表/成员票数拼装方向 top1。

### R-07：推翻超级多数的新风险未绑定被推翻对象

位置：`src/consensus/protocol.ts:1547`。

复现：A 初投得 2/3、B 得 1/3，只有 B 在精修中新增 blocker，随后已被修正并 mitigated；decider 在足长理由中写入 B 的风险 ID，就能选择 B 并完成，因为筛选只判断“来自 Phase 1 之外、severity=blocker、文字被引用”，不验证该证据为何能推翻 A。

建议：显式记录风险首次出现阶段、适用方向、确认人及处置状态；推翻必须引用对原超级多数方向仍构成新阻断依据的证据，并核验书面理由与适用性，不能用任一方向曾出现过的 blocker 充当凭证。

### R-08：非法处理意见可生效，复核缺少处理证据

位置：`src/consensus/protocol.ts:317`、`:1226`、`:1257`、`:1307`、`:1351`、`:1836`。

复现：A 的 blocker 处理意见关联不存在的 `ghost-action`，host 只加 parseError 仍写入 handling；critic 返回 pass 即被改为 mitigated，最终 completed；捕获 critic prompt 可确认其中没有主张者写入的唯一 handling 证据，Phase 4 初审/复核的 riskText 只有风险正文和状态，Phase 6 复核也只传旧 blockerText。

建议：处理 schema、risk/action 引用任一非法即拒绝该处理，不能应用后仅留日志；审查必须收到完整去标识的 handling、linked_actions、相关行动与证据，确认绑定对应草案版本，行动/缓解依据变化后重新审查。

### R-10：不完整 JSON 也能满足 require_peer_review

位置：`src/consensus/protocol.ts:1265`、`:1356`、`:1844`。

复现：配置 require_peer_review=true、无既有 blocker，唯一批评响应为 `{"new_risks":[]}`，没有 verdict 或 blocking_unresolved，仍完成并在 phase4_viable 中记 peer_review=ok；初审用数组真值判断成功，修正/修订复核甚至只检查解析结果非空。

建议：三个审查入口共用严格 CriticOutput 运行时 schema，校验 verdict、数组类型、风险引用及新增风险项后才认定审查完成；非法响应进入有界候补，required 模式无法完成有效审查则阻塞方向。

### R-11：把来源过滤误当成风险不适用证明，接受入口也未闭环

位置：`src/consensus/protocol.ts:1412`、`:1569`、`:1656`、`:1684`。

复现：被过滤 B 提出“所有方向共用数据库已宕机”的 blocker，A 的最终行动还显式 risk_refs 引用 `r-p-02-1`；host 仍仅按 origin 未入选把它 rejected，随后不放入快照或确认材料，结果 `completed/unanimous`；此外，selected 方向的 open blocker 在 Phase 4 已被淘汰，Phase 5 的 risk_decisions 无法为它取得 accepted，M=1 更无此授权入口。

建议：显式评估完整来源台账对所选行动的适用性，行动引用或共享约束涉及的风险不得自动拒绝；仅对有证据不适用的条目记录有理由的 rejected；在方向淘汰前或明确的待批准状态接入配置指定的 decider/user 书面接受流程，并将其处置纳入确认包。

### R-13：候补重复占用正常 critic 额度

位置：`src/consensus/protocol.ts:628`、`:1255`、`:1272`、`:1349`。

原报告两条复现已关闭：K=1、平票失败保留三方向可以完成；同一 run 的 Phase 4 修正及 Phase 6 修订也可完成第二轮确认；但在三方向场景仅让第一个 critic 失败、候补成功，第三方向尚未正常审查就出现 `call class critic: 4 > cap 3`，即使 token cap 为 1,000,000 仍整场 budget_exhausted。

建议：把实际候补调用计入独立、有界的 substitute 请求类，并同步两层预算；为初审/复核明确每方向及全场候补次数，不能一边消耗 substitute 计数，一边让候补挤占其他方向的正常调用额度。

### R-14：哈希更完整，但确认者仍未读到完整材料

位置：`src/consensus/protocol.ts:1674`、`:1707`、`:1718`、`:1960`。

复现：两次合法运行只将同一行动的 risk_refs 从空数组改成已知风险 ID，均 completed，material_hash 确实不同，但去掉哈希字符串后的确认 prompt 完全相同；行动 risk_refs、风险 linked_actions、被 rejected 的风险处置及 dissent 等快照字段没有完整呈现，确认者无法判断这些变化；终态仅重算内部 snapshot，也未验证返回行动与该快照逐字段相等。

建议：定义一份深复制/冻结的规范 FinalPackageSnapshot，从其同一序列化内容计算哈希并生成完整去标识确认材料，包含行动引用和相关风险处理/拒绝证据；终态从已确认快照导出行动并核对，保存完整快照供消费者重算哈希。

### R-16：灰区响应和 embedding 长度契约仍缺校验

位置：`src/consensus/protocol.ts:952`、`:962`、`:1062`、`:1079`。

复现一：灰区只返回 `verdicts: {"pair-1":"same"}`，完全缺少 diff_fields，host 自动补成空数组并合并；复现二：embedding 声明 maxInputChars=1、truncation=none、dedup_strict=true，对超长输入返回向量后，host 记录 length policy cannot complete 却继续 completed；编码调用本身发生在长度检查之前，head/segments 分支也只有日志、未实施声明的处理策略。

建议：编码前验证固定模型/revision、长度与策略，并实际执行/验证指定策略，失败按 strict 配置阻塞或保守不合并；灰区严格校验逐 pair verdict、必需的差异字段/判等记录，缺材料/字段视为 uncertain，不能自动“修补”成可合并结果。

### R-17：补位合并未提交到方向对象，并可耗尽灰区调用

位置：`src/consensus/protocol.ts:1104`、`:1133`、`:630`、`:1036`。

- 复现：A/B 等价合并，补位 C 也等价；clusters 包含 A/B/C，但 Direction.members、dirIndex、co_authors/authorSet 仍只含 A/B，backfill_merged 甚至记录 `p-03 → p-03`，C 被当成非作者 critic/独立 accept，所有人实际都是同阵营作者仍获 unanimous。
- 误阻塞复现：初选 A/B 先经一批灰区合并，补位 C 再需灰区比较，第二次调用立即 `call class gray: 2 > cap 1`；max_pairs 检查也只检查当前批大小，没有核验累计 grayPairsUsed。

建议：完成整个候选池/补位聚类后统一构建方向及完整映射，或每次并簇原子更新成员、代表、计分、风险与作者集合；为补位共享比较缓存和累计 max_pairs，预算覆盖实际批次数，或在一次完整池批量裁决内预取所需判等，越界时保守不合并。

### R-19：真实运行的事件链会断，账本仍不足以重放

位置：`src/consensus/audit.ts:19`、`:30`；`src/consensus/protocol.ts:760`、`:849`、`:1125`、`:1691`、`:1990`；`src/consensus/metering.ts:270`。

- 复现：R-17 的等价补位后，无需外部篡改，direction_built 事件的 members 数组因 clusters 后续 push 从 A/B 变为 A/B/C；重算该事件内容哈希即不等于已存 hash，虽然 prev 链接与 chain_head 表面连续，新增测试仅核对链接而未重算内容。
- 原始输出并未保存：Phase 1 只有截短哈希/长度，其他阶段无完整输入哈希和原始输出；valid_ballot 缺 reasons，package_snapshot 只有哈希，没有包内容，正常角色分配/证据引用映射也不完整，无法据此独立验证判等、引用及 material_hash；终态仍只检查 finalA 与 accepts.length 自洽。
- 迟到回调只向内部 ledger 追加笼统 late_response，终态 snapshot 已复制事件数组，MCP 后续返回的结果拿不到这条新增审计，且回调不保留迟到票的原始响应及绑定信封。

建议：record 时深复制并冻结规范事件数据，snapshot 与运行态解引用；保存可重放的完整去标识输入/原始输出、校验、角色、证据、包快照和逐尝试 usage，并在终态重算聚合/核验内容哈希；给迟到响应提供可持续查询的独立 run 审计存储，绑定原 round/hash，追加审计时保持已发布计票结果冻结。

## P2：应补齐

### R-03：弃权仍绕过 scores 对象校验

位置：`src/consensus/host.ts:116`。

复现：`validateBallot({ranked:[]}, ctx)` 返回 ok=true，`scores:[]` 同样被当作空对象；这已不能抬高 quorum，故降为 P2，但不符合原报告要求的完整票面校验及 §10 的必填字段。

建议：分流弃权前先要求 scores 存在且为非数组对象，再检查空 ranked 对应空 scores；保留弃权不计 Phase 2 quorum 的修复。

### R-22：合并方向评分取错 min/max

位置：`src/consensus/protocol.ts:408`。

复现：两名真实不同偏好的非作者均评过合并方向，X 给成员打 9/1，Y 打 3/3；按 §5 Phase 2 的方向 score=max，X=9、Y=3，应选 Y，当前 minScore 却选 X。

建议：先区分是否评分，再按每位 voter 对成员评分的 max 得出方向真实评分并升序选 critic，沿用统一 direction 映射和同分规则。

### R-24：共享 ledger 只计逻辑调用

位置：`src/consensus/metering.ts:257`；`src/providers/api/openai-compatible.ts:46`；`src/mcp/jobs.ts:193`。

复现：同一真实 provider 类使用本地 SDK 替身，rpd=1，第一个请求 503、内部重试成功，实际发起 2 次请求，scheduler.callsMade=1、usage 也只有 1 条；MCP 的共享 ledger 已接上，但仍不能约束实际尝试。

建议：结合 R-01 把 scheduler/ledger 下沉到每次实际传输请求的发起前，所有重试重新获取配额；确认窗口到期后还在排队的请求应能取消排队或至少停止发起后续生成。

## 两处实现裁量

**a. host 代处置风险：角色本身可以接受，当前判定逻辑不可以。** §5 将 accepted 的权限明确给配置指定的 decider/user，而 rejected 要求有理由，没有禁止 host 对可验证的不适用风险作程序性处置；因此对确实只影响落选方案的风险写 actor=host/rejected 有依据，但来源方向未入选不等于风险与胜者无关，当前 blanket reject 被 R-11 的共享风险/显式 risk_refs 反例推翻，不能视为有权限就可免除适用性验证。

**b. 默认预算 200,000：与 §9 一致，可以保留，但 181,290 不能作为充分性证明。** 算术余量为 18,710（相对所称上界约 10.3%），协议若有真实硬上界并不要求再加安全系数；问题是当前值来自样例输入、字符估算、未强制输出帽及不完整重试模型，既非实测账单上界也非可靠准入上界，更不代表其他 N/议题均能放行；应先完成 R-01，再按实际配置公布估算/上界，超默认 cap 时零调用阻塞并由配置决定预算，不能仅调高默认值掩盖缺口。

本地复现脚本：`/tmp/witan-r2-probes.mts`，结果：`/tmp/witan-r2-probes.json`；运行方式：`node --import tsx /tmp/witan-r2-probes.mts`（在仓库根目录）。本次只写评审报告，原同名设计复核报告已备份为 `/tmp/witan-consensus-design-r2-before-impl-review.md`，未修改业务实现或 v1。

## 总体结论

**否，不可合并进 `release/v0.3`：86 项测试及类型检查虽全部通过，真实预算、风险处置、异议证据、补位独立性与可重放审计仍有协议级缺口及合法路径误阻塞，须先关闭上述 P1。**
