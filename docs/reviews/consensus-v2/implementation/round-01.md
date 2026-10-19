# witan 共识协议 v2 实现评审

评审基准：`feature/consensus-v2`，HEAD `de6433d`；唯一协议依据为 `docs/consensus-v2.md`。先完整阅读文档，再检查五个新模块、测试和 CLI/MCP/配置接线；未修改业务实现或 v1。

验证：`npm test -- --no-file-parallelism` 的 55 个测试全部通过；`npm run build -- --noEmit` 通过。另外用本地脚本化 provider 执行了 26 组协议场景，复现下列关键问题，没有调用外部模型。现有 v2 测试的两个端到端用例均走 M=1、无 blocker、全员 accept 的路径，未覆盖这些主要失败分支。

## P1：必须修

### R-01：名义估算、token 上界和两层预留均未实现，配置的预算上限无效

- **位置**：`src/consensus/protocol.ts:76`、`:102`、`:271`；`src/consensus/types.ts:173`。
- **问题**：`CallBudget` 只计算逻辑调用次数；`budget_cap_tokens` 从未在执行代码中读取。没有按实际 prompt 计算的名义估算、`T_upper`、run 准入预留或每次实际尝试预留。复现：设置 `budget_cap_tokens: 1`，仍发出 11 次模型调用并返回 `completed/unanimous`。复用的 provider 内部还会重试，而 host 只扣一次调用；provider 接口既不接受计费输出上限，也不返回 usage，部分阶段字符串也没有 host 长度上限。
- **协议依据**：§2 P2；§7.2 要求按实际 prompt 计算 H；§7.3 要求 `Σ a_j·(I_j+O_j)`、发起前原子预留、重试逐次预留、usage 缺失按上界计入，且要求真实 token/输出上限。调用计数不能替代 token 预算。
- **修复建议**：为 v2 建立能观测每次实际尝试的调用适配层，固定并验证输入/输出 token 上限，覆盖 SDK/transport 重试与不可取消的在途请求。先生成名义估算和上界并原子检查预算，再允许任何生成请求；每次尝试单独预留和结算。无法提供可靠上界的 transport 应拒绝 v2 准入。补充小预算时零生成调用的回归场景。

### R-02：v2 准入没有落实 zero-tool 要求

- **位置**：`src/consensus/protocol.ts:325`、`:333`；复用边界为 `src/providers/cli/codex.ts:20`、`src/providers/cli/claude-code.ts:15`。
- **问题**：v2 仅检查 provider 的 `available` 状态，随后直接复用现有 CLI provider。Codex 使用 `read-only` sandbox，仍保留工具能力；Claude Code 只传 `--print`，没有关闭工具。空临时目录和禁止写文件不能保证零工具调用，现有接口也没有可供 v2 检查的强制无工具能力声明。
- **协议依据**：§2 P5 将零工具列为 provider 准入条件，要求 transport 层强制；§11 Zero-tool 要求诱导测试覆盖。只读执行不等于零工具审议。
- **修复建议**：在 v2 专用 provider 适配/准入中要求可验证的工具禁用配置；不能强制禁用的 transport 不得用于 v2。用假 CLI 或 transport 捕获验证实际参数，并测试候选内容诱导工具调用时仍无法使用工具。此修改可局限于 v2，不要求重构 v1。

### R-03：Phase 2 将弃权计入 quorum，且弃权分支绕过完整票面校验

- **位置**：`src/consensus/protocol.ts:428`；`src/consensus/host.ts:114`。
- **问题**：`validBallots.length` 包含空 `ranked` 的弃权票，却被用于 Phase 2 quorum。复现：E=3，仅 Bob 投出一张非空票，另两人弃权，仍通过 Phase 2，最终可以 `completed/unanimous`。此外，弃权分支在检查 `reasons` 之前直接返回成功，遗漏 `scores` 也被接受；带非法 reasons key 的空票同样能充当 quorum 响应。
- **协议依据**：§5 Phase 2 明确“弃权……不帮助满足 quorum”，并要求任一票面校验失败整票作废。Phase 6 的 abstain 则按 §5 Phase 6 计入响应，两阶段口径不同。
- **修复建议**：先严格校验完整 ballot，再用合法且非弃权的票数检查 Phase 2 quorum；弃权保留为审计记录。Phase 6 仍按 accept+reject+abstain 检查，不要共用错误的响应计数。

### R-04：M>1 要求 dissent，但 prompt 和输入证据不足以让模型产出合法 dissent

- **位置**：`src/consensus/prompts.ts:145`、`:170`；`src/consensus/protocol.ts:933`、`:1007`。
- **问题**：解析器要求每个被否决方向都出现在 `raw.dissent` 中，但 `DECIDER_SELECT_PROMPT` 的输出示例完全没有 dissent，也没有引用格式。对 viable 方向，输入只有行动文本和分数；所谓异议证据只含已过滤 proposal 的 summary，缺少可引用的 ballot reasons、结构字段及风险条目。复现：两个合法精修方向，decider 严格按当前 prompt 返回选择、充分理由和行动包，即被 `blocked(validation_failed)`，原因是缺少 `d-02` 的 dissent。
- **协议依据**：§5 Phase 5 的简写 schema 虽未列 dissent，§6 明确要求 decider 每项 dissent 含三个字段并逐项覆盖，因此要求输出 dissent 本身正确；§2 P4、§4.4 和 §6 要求交接材料足以验证这些引用。
- **修复建议**：统一 Phase 5 类型、prompt 和运行时 schema，显式要求 dissent 三字段。向 decider 提供所有候选/受保护异议的去标识证据及可解析引用；说明选定一个方向后，其他哪些方向必须回应。不能让模型猜测 host 隐藏的证据或字段。

### R-05：dissent 只校验覆盖和字符串类型，没有验证引用；M=1 的 host 合成也不满足证据要求

- **位置**：`src/consensus/protocol.ts:1015`、`:1040`、`:1353`。
- **问题**：注释称会校验引用归属，实际只检查三个字段是否为字符串，未解析引用、查询来源或排除 decider 自身。复现：`strongest_argument_ref: "NONEXISTENT:reference"` 仍可得到 `completed/unanimous`。M=1 使用 `ballot:reason:<proposal_id>`，没有 voter/具体理由定位，任取第一条理由称为“最强论点”；`rejected_because` 固定为唯一候选获胜/初投无多数，没有根据具体论点给出处置依据。proposal 回退也没有明确注明回退原因。
- **协议依据**：§4.3 No self-approval；§6 要求引用真实存在、来自其他模型、归属于被回应方向，回退 goal/key_actions 时注明回退，且每项异议都必须得到回应。M=1 没有豁免。
- **修复建议**：建立 host 证据引用表，将引用绑定稳定的来源、方向、字段及审计层作者；统一验证 M=1/M>1 的引用和实际处置原因。host 只能根据已保存的投票、精修或淘汰证据组装回应；缺少依据时阻塞，不能用固定模板声称已回应最强论点。

### R-06：required_dissent_ids 使用最大票数而非最终胜者票数，并混用合并前后的评分口径

- **位置**：`src/consensus/protocol.ts:894`、`:896`、`:904`、`:985`。
- **问题**：`winnerTop1` 在 decider 选择前取 viable 最大值，选择较低票方向后不更新；filtered 集合又保存原始 `proposal_id/c.top1`，没有按固定 direction 映射聚合。复现：初投 A=3、B=1、C=1，A/C 入围，最终选 C；只回应 A、不回应被过滤的 B，也能完成。按最终胜者 C 的 1 票，B 应满足 70% 阈值。已合并但被阻塞的方向也可能被按代表成员的票数计算，遗漏其他成员贡献。
- **协议依据**：§6 公式要求 `70% × top1(胜选方向)`，并强调固定候选映射及 §5 Phase 2 的 `top1(D)` 口径；§5 Phase 3 要按合并方向重新聚合。
- **修复建议**：在选择前提供完整潜在异议证据；选定后按最终方向的 top1 和统一的 proposal→direction 映射生成 required 集合，再校验覆盖。已合并方向统一按方向聚合计分，证据来源 ID 另行保留。

### R-07：推翻初投超级多数与裁决理由的硬条件只写在 prompt 中

- **位置**：`src/consensus/prompts.ts:165`；`src/consensus/protocol.ts:979`、`:1002`。
- **问题**：host 没有检查选出的方向是否推翻了初投超级多数，也没有要求或验证“初投不可见的新 blocker”证据。`decision_rationale < 50` 只追加 parseErrors，不阻止执行。复现：A 获 2/3 top-1、B 获 1/3，全程没有新增 blocker；decider 选择 B，理由仅 `"x"`，提供所需 dissent ID 后仍可完成。
- **协议依据**：§5 Phase 5 将“仅当精修暴露新阻断风险”及书面证据作为推翻条件，并要求 rationale ≥50 字；§4.4 明确规则由 host 校验，不能依赖模型自律。
- **修复建议**：保存初投超级多数方向及各风险出现阶段。对推翻操作要求绑定新增 blocker ID 和新证据，host 校验其来源、时间及适用性；理由不达要求或无合法推翻依据时拒绝组包。新包仍必须完整确认。

### R-08：Phase 4 的风险处理字段与 prompt 不一致，合法修复无法关闭 blocker

- **位置**：`src/consensus/prompts.ts:88`；`src/consensus/protocol.ts:768`、`:828`、`:851`。
- **问题**：prompt 要求在 `risk_handling[{risk_id, handling, linked_actions}]` 中提交处理意见，host 却只从 `residual_risks[{source_risk_id, handling}]` 取 handling。修正响应更是只读取行动，丢弃修正后的风险处理意见。首次批评者 pass 也不能确认已缓解风险，既有 blocker 总会触发修正。复现：主张者、修正者按 prompt 提供处理证据，批评者两次 pass，风险仍 open；Phase 4 却被记为 viable，最终才因 open blocker 阻塞。
- **协议依据**：§5 Phase 4 要求主张者处理既有风险、非作者确认缓解，只有未解决 blocker 才进入一次修正；§10 要求阶段 schema 契约一致。
- **修复建议**：明确一份运行时 schema，首次草案和修正均解析同一风险处理结构，校验 risk/action 引用、处理证据及非作者确认。第一次复核已通过的缓解无需再修正；修正后仍未合法关闭的 blocker 应立即使该方向阻塞。

### R-09：Phase 4 修正复核丢弃新增风险，并可关闭批评者明确列为未解决的 blocker

- **位置**：`src/consensus/protocol.ts:848`、`:851`、`:859`。
- **问题**：修正复核只读取 verdict 和 blocking_unresolved，完全不处理该次输出的 new_risks。另在 verdict=pass 时，会先将 unresolved 中所有带旧 handling 的风险改为 mitigated，再通过 `status === 'open'` 过滤 stillOpen，导致明确未解决项被抹掉。两个反例均已复现：复核新增 blocker 被丢弃后完成；复核返回 `pass` 同时列出原 blocker 未解决，原风险仍被关闭并完成。
- **协议依据**：§5 Phase 4 要求来源风险与所有新增风险单调积累；修正后仍未解决必须 direction_blocked；§2 P1 要求证据/风险处理历史单调积累。
- **修复建议**：所有批评调用共用完整风险解析与登记流程。先登记新增风险，再逐 ID 验证解决证据；blocking_unresolved 中的项目不得关闭，矛盾输出应拒绝或保守视为未解决。一次修正后仍有 blocker 即阻塞该方向。

### R-10：批评者调用失败时仍能把 peer review 当作成功

- **位置**：`src/consensus/protocol.ts:734`、`:795`、`:866`、`:876`。
- **问题**：`require_peer_review` 只检查是否找到了 critic ID；实际调用失败或解析失败后仅记录错误，只要此前没有 open blocker 就继续 refined，并将 Phase 4 标为 ok。peerReview/independentReviewer 的实际状态没有进入结果或角色审计。复现：`require_peer_review: true`，批评者抛出 transport 错误，最终仍 `completed/unanimous`。
- **协议依据**：§5 Phase 4 的独立审查及降级链、`require_peer_review=true` 时必须阻塞的约束；§4.2 要记录后续 failed_phases，不能把未发生的审查记为完成。
- **修复建议**：区分“选到角色”和“完成合法审查”。调用失败后按有界候补规则处理；required 模式下没有成功审查则阻塞该方向。可降级模式也必须明确记录 skipped/failed 及其原因，不能报 peer review 成功。

### R-11：统一风险台账缺少出局方向处置及 accepted/rejected 权限流程，方向级 blocker 会污染整场

- **位置**：`src/consensus/protocol.ts:747`、`:881`、`:1349`；`src/consensus/types.ts:171`。
- **问题**：精修只处理当前候选成员的风险，终态却检查所有来源方向的 blocker。低票被过滤方向的 blocker 没有任何处理入口；Phase 4 已出局方向留下的 open blocker 也会阻止其他可执行方向完成。`risk_accept_authority` 仅存在于配置/校验，运行逻辑没有 accepted 或 rejected 转换，也没有书面批准入口。复现：唯一入围方向无风险，低票方向有一个只影响自身方案的 blocker，整场确认后仍因该风险 open 被阻塞。
- **协议依据**：§5 Phase 4 明确方向级阻塞不应终止仍有可执行候选的整场；风险状态机要求授权接受及有理由的拒绝；§6 要求低票方向 blocker 也有处理结论。
- **修复建议**：在最终组包前处理完整来源风险台账，包含被过滤/被阻塞方向。与所选行动无关的 blocker 可由有权限的主体附理由 rejected；仍适用的必须合法 mitigated，或按 `risk_accept_authority` 取得书面 accepted 批准，待批期间保持不可执行。保留所有来源 ID 和转换历史，不能通过删除风险绕过终态检查。

### R-12：Phase 6 的独立性判断与修订角色未正确使用方向作者集合

- **位置**：`src/consensus/protocol.ts:1171`、`:1245`、`:1292`。
- **问题**：独立支持只排除代表作者和 decider，遗漏 co_authors；修订批评者直接取 E 中作者的下一人，也未排除 co_authors 或复用 Phase 4 的独立批评者。复现：Alice/Bob 合并为同方向，只有这两位作者 accept、唯一非作者 Carol reject，仍得到 supermajority；修订复核恰由 co-author Bob 完成。此外，在 M=1、host 组包且 decider 不是该方向作者时，无条件排除 decider 又过严：E=2、两人全 accept 的合法非作者支持被排除，反而阻塞。修订缓解记录还没有保存复核人的 decided_by。
- **协议依据**：§4.3 要求同一版本至少一个非作者 accept；§5 Phase 3 定义 co_authors 与同阵营；Phase 6 修订必须沿用 Phase 4 明确排除全部 co_authors 的角色规则，风险关闭须有非作者确认记录。文档没有把 M=1 中所有非作者 decider 的确认票一律排除。
- **修复建议**：持久化每个方向的完整作者集合及实际修订角色。按作者集合判定独立支持；对 M=1 的非作者 decider 不因角色名额外否定其票。修订继续使用 Phase 4 的选择/候补规则，排除所有作者，记录 handling、actor、decided_by 和证据；无独立复核能力时按协议阻塞。

### R-13：逻辑调用上限没有覆盖平票扩容和 Phase 6 修订的合法路径

- **位置**：`src/consensus/protocol.ts:275`、`:476`、`:823`、`:1185`。
- **问题**：advocate/critic/fix/fixReview 的上限按配置 K 计算，但平票失败可令实际候选数大于 K；Phase 4 修正和 Phase 6 修订还共用 `fix: K`、`fixReview: K`。复现一：K=1、三方向平票、平票调用失败，保留三方向后在第二个 advocate 调用前预算耗尽。复现二：K=1，Phase 4 已用一次合法修正，Phase 6 首次新 blocker 的修订立即被误报预算耗尽，尽管 confirm_revote_max 仍有余额。
- **协议依据**：§5 Phase 2 要求平票失败保留全部并列，预算必须覆盖实际候选池；§7.2/§7.3 的候选池、修正清单及 Phase 6 有界修订成本要求；§5 Phase 6 的重确认计数不能被不相关调用计数提前替代。
- **修复建议**：准入时按候选池最坏规模预留，实际角色调用上限覆盖扩容后的 M。分别计算 Phase 4 每方向一次修正与 run 级 Phase 6 修订/复核的额度，并纳入 R-01 的 token 上界；保留共享 revote 计数且不在角色/方向改变时重置。

### R-14：确认材料与哈希没有完整绑定最终行动包、约束和风险处理

- **位置**：`src/consensus/protocol.ts:1059`、`:1088`、`:1094`、`:1342`。
- **问题**：哈希载荷没有关键约束，风险只含 ID/severity/status，没有正文、handling、linked_actions 或决定证据，rejected 风险整个排除。确认 prompt 又丢弃行动的 risk_refs，并只展示 open 风险正文，无法审阅已缓解/接受的风险处理。复现：修改来源风险正文和所选方向的关键约束，保留行动和风险 ID/status，仍生成相同 material_hash 并完成。
- **协议依据**：§5 版本/哈希规则、Phase 5 要求哈希覆盖所选方向、行动、关键约束和风险处理；Phase 6 要确认同一最终行动包，终态验证行动属于已确认版本。风险说明和处理证据不能只保存在旁路可变对象中。
- **修复建议**：定义不可变、规范化的完整 FinalPackage，显式保存关键约束、完整行动字段及去标识后的风险/处理证据。对同一份序列化快照计算哈希并发给所有确认者；任何实质字段修改都产生新版本并使旧票/授权失效。增加单字段变化必须改变哈希的覆盖。

### R-15：确认中新增 major/minor 会修改当前哈希载荷，却不产生新版本或重确认

- **位置**：`src/consensus/protocol.ts:1147`、`:1271`、`:1288`、`:1343`。
- **问题**：确认响应中的所有风险直接加入全局 risks，而 packagePayload 每次从该可变数组生成。只有 newBlockers 非空才更新 material_version/hash。复现：全员 accept，Bob 新增一条 minor 风险，流程不修订、不重确认，终态重算哈希发现不一致，返回 `blocked(validation_failed)`。所有 major/minor 新风险都会触发同类无恢复路径的失败。
- **协议依据**：§5 的版本规则要求实质改变使旧确认失效；Phase 6 允许登记各严重级别的新风险，并要求版本一致、风险集合完整及有界重确认。不能修改已确认版本后仅在最后发现自相矛盾。
- **修复建议**：确认始终针对不可变快照，将新增发现先存入独立台账/待处理集；明确哪些发现改变执行包或风险处置。需要改包时统一走新版本与共享额度内的完整重确认；仅属审计附注的发现也应保留，但不要偷偷改写正在计票的哈希载荷。

### R-16：灰区裁决看到的是静默截断正文，缺少判等必需的结构与风险字段

- **位置**：`src/consensus/protocol.ts:509`、`:576`、`:589`；`src/consensus/prompts.ts:198`；`src/consensus/embedding.ts:12`。
- **问题**：灰区 prompt 只传 `proposal.slice(0,4000)`，没有 proposal 的 goal/constraints/key_actions/numeric_conditions 或完整 blocker 风险信息。响应只需给 same/different，没有差异字段或等价依据；same 随即用于合并。复现：两 proposal 的 numeric_conditions 分别 TTL=30s/60s，相似度 0.8；裁决输入看不到该差异，返回 same 即合并。4000 字符之后的关键正文也会无记录地消失。embedding 调用前同样没有固定模型 revision、输入长度上限/策略的校验接口。
- **协议依据**：§5 Phase 3 要求全文编码、固定模型/revision、受控长度策略，灰区判定附差异字段；“相似度只提名，不证明等价”，判等记录须含结构差异与依据。
- **修复建议**：灰区发送去标识的完整结构字段、风险集合与受控正文，消除无记录的 slice。校验判定结构、pair 归属和差异/等价依据；缺失关键材料或无法完成长度策略时保守不合并（strict 模式阻塞）。为 embedding 适配器补齐模型/revision、长度约束及失败契约。

### R-17：补位直接创建新方向，跳过 embedding、判等和完整簇检查

- **位置**：`src/consensus/protocol.ts:642`。
- **问题**：合并后不足 K_eff 时，对原排名下一个 proposal 直接创建单成员方向，没有与已形成的簇比较。复现：A/B 完全等价并合并，补位 C 也具有相同正文和全部关键结构，仍成为第二个方向，并在 Phase 5 被作为相互竞争/否决的方向处理。这也使补位比较完全绕过 max_pairs、缓存及其预算。
- **协议依据**：§5 Phase 3 补位必须得到 K_eff 个互异方向，新增灰区比较纳入共同上限；每个成员需与簇内全部成员通过判等，不可用未检查的补位绕开规则。
- **修复建议**：让初选和补位共用确定性的增量去重流程；补位项编码、与已有簇完整检查，等价时加入簇并继续向后补位，直到互异方向足够或池耗尽。比较缓存、max_pairs 和调用/token 预算覆盖整个池。

### R-18：终态没有验证行动非空和字段合法，空行动包可被授予 completed

- **位置**：`src/consensus/protocol.ts:756`、`:762`、`:987`、`:1338`。
- **问题**：只检查 action_items 是数组，随后通过 String 强制转换和默认值“修补”字段；终态仅检查 ID 是否重复，没有检查行动数量和非空文本，也不验证 risk_refs 是否存在。复现：主张者返回 `action_items: []`，所有确认者 accept，即返回 `completed/unanimous` 且行动数组为空。空文本/悬空 risk_refs 同样没有被拒绝。
- **协议依据**：§3 将 completed 定义为 action_items 非空且全部通过校验；§5 Phase 6 的终态校验要求批准的行动属于候选/确认版本，结构化交接不能靠字符串强制转换伪造合法性。
- **修复建议**：草案、裁决包、修订包共用严格行动 schema：非空列表、合法唯一 ID、非空 text/owner、已知 risk_refs，拒绝不合法数据。组包前验证一次，最终再针对已确认快照验证；空可执行候选应以相应非 completed 终态结束。

### R-19：审计不能重放计票、合并、确认或风险状态，终态统计无法核验

- **位置**：`src/consensus/protocol.ts:109`、`:312`、`:393`、`:1081`、`:1360`、`:1388`。
- **问题**：audit 主要保存 call/阶段字符串，没有配置快照、匿名映射、原始输出、有效票面、成员/角色映射、风险转换证据或 usage。确认代码虽注释了四元组，实际没有保存逐票 `(run_id, round, material_hash, voter_id, vote)`；最终只验证 `A === accepts.length`。迟到响应被 Promise.race 丢弃，没有迟到审计，late_votes 永远为 0。chain_head 只是整个字符串数组的一次哈希，没有实现事件链。多数 blocked 分支还通过 finish 默认把已冻结 participants 输出为 `[]`。
- **协议依据**：§5 Phase 6 要求保存确认记录，迟到/重复/旧票只入审计；§12 要求无需重新调用模型即可重放计分/分级/合并，host 计算规范事件链；§4.2 冻结 E 不因后续失败消失。
- **修复建议**：保存脱敏配置快照及结构化审计事件，包括各调用输入哈希/原始输出/验证结果、匿名映射、ballot、簇/角色及风险转换、逐票信封与 usage。对规范事件按顺序串链，终态从这些记录重算统计。所有终态保留 E 和已有证据；迟到回调只能追加审计，不修改已发出的协议结果。

### R-20：MCP 丢弃原生 v2 结果，消费者无法获得协议版本、共识等级或已确认包身份

- **位置**：`src/mcp/jobs.ts:182`、`:239`；`src/consensus/protocol.ts:1420`。
- **问题**：v2 结果立即适配成 v1 DeliberationResult，原生 v2 对象未保留；jobToResult 仍仅返回 v1 形状。protocol_version、consensus_level、material_hash/version、confirmation、风险台账、stop_reason、block_reason、audit 全部丢失；deadlock 被压成 partial，dissent 对象也被压成字符串。对实际 v2 完成结果调用适配及 jobToResult，返回键中没有 protocol_version/material_hash。调用方因此不能识别或核验获得共识的具体执行包。
- **协议依据**：§3 要区分运行状态与共识等级；§10 明确 v1/v2 行动及 dissent 不兼容，必须用 protocol_version 区分，显式适配不能取代 v2 原生结果契约。
- **修复建议**：Job 保存带协议判别的原生结果，v2 状态查询返回原生 result-v2 或完整的带版本 v2 子对象。v1 既有返回形状保持原样；如保留兼容视图，明确标为适配视图，同时保留原始状态、等级、哈希、确认和审计数据。

### R-21：A=0 或缺少独立支持时仍调用授权，并将有效否决结果误归为 blocked

- **位置**：`src/consensus/protocol.ts:1299`、`:1318`。
- **问题**：所有 level=null 的情况都触发 decider 授权，包含已不可能获得任何等级的 A=0/无独立支持。若 decider 返回 authorize，就产生 `blocked(validation_failed, stop_reason=quorum_failed)`。复现：E=3，三人合法 reject、quorum 完整，decider authorize 后结果是上述 blocked，尽管不存在 quorum 或调用失败。
- **协议依据**：§5 Phase 6 分级顺序明确 A≥1、非作者支持、显式授权缺一不可，否则 deadlock；§3 区分“审议完成但无法形成决策”与“证据/调用不足”。零赞成没有被授级这一点已守住，但终态仍违反契约。
- **修复建议**：先检查 A 和独立支持；已满足 quorum 但缺少任一必要支持条件时直接 `deadlock/undecidable`，不消耗授权调用。只有有合法独立 accept、但未达超级多数时才请求授权，并保持对应的失败/拒绝分类。

### R-22：批评者排序把“未评价”当成最低分，错误优先选择未评分者

- **位置**：`src/consensus/protocol.ts:716`、`:720`、`:728`。
- **问题**：对未评分方向赋值 -1，并直接与真实 1–10 分一起升序排序；只要 top-1 投过其他方向，就被认作真实反对者。复现：Bob top-1 投 C、没有评价 A；Carol top-1 投 B、给 A 打过真实分数；A 入围后 Bob 因 -1 排在 Carol 前面，被选为实际反对者，而不是选择有真实评分的 Carol。
- **协议依据**：§5 Phase 2 明确未列出方向是“未评价”，批评者选择时不得当作真实最低分；Phase 4 首选有真实不同偏好且给本方向打分最低的非作者，否则才降级 independent_reviewer。
- **修复建议**：将“是否评价过该方向”与分数分开保存；首选池要求不同 top-1 且有合法成员评分，再按合并方向真实评分排序。首选池为空才进入非作者降级链，并正确记录 independent_reviewer；不能用 -1/0 哨兵参与最低评分竞争。

## P2：建议修

### R-23：配置校验未覆盖默认值组合和若干运行时类型

- **位置**：`src/consensus/types.ts:197`、`:202`、`:220`；`src/config/loader.ts:72`。
- **问题**：阈值关系仅在两个字段均显式配置时比较。仅设置 `dedup_tau_auto: 0.5` 会与默认 tau_low=0.75 组合成倒置区间，却被接受；布尔字段、dedup_model 类型、budget_cap_tokens 的有限正整数范围都未检查。YAML 中 `require_peer_review: "false"` 是字符串，却会按真值执行。上述非法组合已验证能通过校验。
- **协议依据**：§9 将这些项定义为有明确类型/约束的协议配置；§5 Phase 3 的阈值区间和严格模式语义依赖合法配置。预算执行本身另见 R-01。
- **修复建议**：先验证原始配置对象/字段类型，再合并默认值，对完整 resolved 配置执行交叉字段和范围检查；对布尔、模型/revision 字符串、token cap 显式校验。CLI/MCP/直接函数入口使用同一验证结果。

### R-24：v2 MCP 调用绕过已有共享配额账本

- **位置**：`src/mcp/jobs.ts:184`、`:200`；`src/consensus/protocol.ts:102`、`:1105`。
- **问题**：v1 分支传入使用 JobManager 共享 ledger 的 QuotaScheduler，v2 则直接并行 provider.chat，完全忽略 participant 的 rpm/rpd。多个 v2 job 或 v1/v2 混合运行时，v2 消耗不会记入共享账本，其他任务仍按未消耗处理，容易触发限流/日额度失败。
- **协议依据**：§7.3 要覆盖 provider 的实际尝试及失败消费；§9 的可预算运行要求不能依赖绕过 provider 配额后的偶然成功。这也是现有配置配额语义在新增接线中的退化。
- **修复建议**：为 v2 注入同一共享 scheduler/ledger，在每次实际尝试中统一排队、记账并结合确认窗口处理排队时间；保持 E 和既有合法票不变。无需调整 v1 协议实现。

### R-25：result-v2 在 TypeScript 中并非判别式类型

- **位置**：`src/consensus/types.ts:119`；`src/consensus/protocol.ts:291`。
- **问题**：ConsensusResultV2 是单一 interface，status、consensus_level、block_reason、行动及确认字段互不约束；finish 又允许 Partial 覆盖任何字段。`completed + null 等级`、`blocked + 非空行动`、非完成状态缺少 block_reason 等非法组合均能通过类型检查，削弱了协议终态保护。
- **协议依据**：§5 Phase 6 明确 result-v2 为判别式 schema；§3 对各终态规定了互斥必填字段。
- **修复建议**：用以 status 区分的 union 定义 completed 与 blocked/deadlock，分别约束等级、原因、行动和确认字段；提供对应构造器并配合运行时验证。不要用宽泛 Partial 直接覆盖终态约束。

## 对两处实现判断的明确结论

**a. M=1 host 合成 dissent；M>1 要求 decider 输出 dissent：职责划分正确，当前实现必须改。** §5 Phase 5 明确 M=1 由 host 组包，§6 又明确所有 required dissent 都须逐项回应；M>1 要求 decider 输出 dissent 有 §6 的直接依据，不能因 §5 的简写 schema 漏列字段而删除要求。但当前 M>1 prompt/证据包不完整（R-04），引用没有校验，M=1 还用不可定位的引用及固定理由代替实际回应（R-05）；必须补齐后才能认为符合协议。

**b. 重确认次数用尽后新增 blocker → blocked(validation_failed)，stop_reason=round_cap：可以接受，无需单独修改这个映射。** §5 Phase 6 要求额度用尽的新包不可执行，并允许缺证据时 blocked；§3 的 validation_failed 与 §6 的 round_cap 均为合法枚举。这里独立复核/重确认流程无法再完成，保守阻塞有依据。已复现第二轮再次新增 blocker，结果无等级、无行动且保留 open 风险；符合禁止执行的要求。应保留次数、风险来源等审计证据，实际调用额度不完整的问题按 R-13 修复，不能把那个提前耗尽误当成此处合法 round_cap。

## 总体结论

**否，尚未达到可合并进 `release/v0.3` 的质量：计票纯函数基本守住冻结 E、等权及 A=0 禁授级，但预算、独立审查、风险关闭、异议证据、最终包绑定和 MCP 结果契约仍存在必须修复的协议级缺口。**
