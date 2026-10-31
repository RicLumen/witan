---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b, Protocol v2 with known limitations
---

# Protocol v2：六阶段共识规范

> 本规范已有 [TypeScript 实现](../../src/consensus/protocol.ts)，与 [Protocol v1](deliberation-v1.md)共存。implemented 表示已有实现，不表示所有设计条款或历史问题已验收通过。直接 CLI/MCP 默认 v1，Host `/deliberate` 命令默认 v2；产品版本与协议版本分别命名。

## 文档修订与证据边界

设计正文经 79d045c、4e93e4a 修订；以 Git 历史追踪 Spec 修订，不沿用“设计评审第二轮”作为当前实现状态。P2 只更新本头部与现行导航，§1 起的设计正文保留。

- [设计首轮](../reviews/consensus-v2/design/round-01.md)：11 P1、5 P2；[设计第二轮](../reviews/consensus-v2/design/round-02.md)：4 项通过、12 项部分通过，并提出 R2-01..R2-10。后者从 Git 历史恢复，与[实现第二轮](../reviews/consensus-v2/implementation/round-02.md)是不同报告。
- [实现 R1～R4](../reviews/README.md)各有独立基线。R4 只验证 R-04/R-08/R-10/R-11，不代表实现 R-01..R-25 全部关闭；逐项状态见[台账](../reviews/status.md)。
- 真实 token/usage 与硬上限、完整可重放审计、异议/风险及包确认的部分校验仍有限制。正文中的“必须”是目标契约，不能据此把未实现的要求写成运行保障。
- 默认 embedding 为保守 null adapter，未接真实模型。直接 CLI v2 与 MCP 共用持久配额账本（[CLI-V2-SCHEDULER](../development/known-issues.md) 已关闭）。入口差异见[配置指南](../guides/configuration.md)。
- §8 保留了历史建议制、触发清单等设计描述；当前产品方向与 Host 命令采取显式召集，相关产品差异见 [ROADMAP](../../ROADMAP.md)，本轮不改调用行为或重写历史正文。

返回[文档导航](../README.md)。

## §1 背景：v1 的三个问题

1. **目标错位**：v1 优化的是"辩论充分性"，但用户真正要的是"多模型达成共识"。辩论可以无限进行，共识必须收敛。
2. **隐性 O(N²)**：交叉质询阶段每个模型要读 N-1 家的发言再写批判，输入 token 随 N² 增长。N=3 时无感，N=6 时爆炸。
3. **固定轮次 = token 剧场**：serdardb 实测固定轮次一半是"token 剧场"——模型在没分歧时还在硬写批判。v2 用"收敛即停 + 硬上限"代替固定轮次。

## §2 设计原则

- **P1 可验证进展**：协议结束必须有明确的停止原因（确认通过 / 明确不可裁决 / 无新增可处理问题 / 预算耗尽 / 轮次上限），且已记录的证据与风险处理历史单调积累。**不**要求"分歧数量"单调减少（新增的合理风险可能暂时增加分歧）。
- **P2 成本可预算**：一次合议的总 token 必须在发起前给出名义估算与最坏上界（见 §7），且与 N 的关系明确。
- **P3 盲与匿名**：任何"评价他人"环节必须盲（随机匿名标签、看不到他人评价）；**Phase 2 禁止自投**（见 §4）。
- **P4 结构化交接**：阶段之间传递带 JSON Schema 的数据，不是散文。聚合（计分、分级）由 host 计算，不由模型自报。
- **P5 decide-only 不动摇**：审议侧所有模型零工具（provider 准入条件，transport 层强制）；唯一执行者是 host。embedding、计分、哈希等程序步骤由 host 执行，审议模型不调用工具。

## §3 运行状态模型（状态 ≠ 共识等级）

一次合议有两套正交的输出，**禁止混用**：

```json
{
  "protocol_version": "witan-consensus/v2",
  "status": "completed | blocked | deadlock",
  "consensus_level": "unanimous | supermajority | plurality_decider | null",
  "block_reason": "仅 blocked/deadlock 时必填，枚举+一句话"
}
```

- `completed`：走完协议并产出可执行行动（`consensus_level` 必为前三者之一，`action_items` 非空且全部通过校验）。
- `blocked`：证据不足无法审议（法定参与数不够、候选为空、预算耗尽、关键调用失败……）。**`consensus_level: null`，`action_items: []`**，不许给可执行批准。
- `deadlock`：审议有效完成但无法形成决策（decider 明确无法裁决）。同样 `consensus_level: null`，`action_items: []`。
- `block_reason` 枚举：`quorum_not_met | no_candidates | budget_exhausted | provider_failure | undecidable | validation_failed`。
- `stop_reason` 枚举：`confirmed | undecidable | no_actionable_issues | budget_exhausted | round_cap | quorum_failed | validation_failed`。`block_reason: validation_failed` 的停止原因是 `validation_failed`（重确认额度用尽仍为 `round_cap`），不得写成 `quorum_failed`。

## §4 身份、资格与匿名

### 4.1 稳定身份

- host 为每个 proposal 分配稳定 `proposal_id`（如 `p-01`）；展示给模型的匿名标签（A/B/C/D）**每次调用随机重排**，标签→ID 映射只存在 host 审计层。
- 投票者、作者、角色（主张者/批评者）的真实身份同样只存 host；进入模型 prompt 前剥离作者名、角色名及可回推身份的字段。

### 4.2 合资格名单、quorum 与分母口径（投票前冻结）

- 在 Phase 2 开始前，host 冻结合资格 deliberator 名单 `E`（Phase 1 成功产出合法 proposal 者）。`W_E` = E 的总权重（默认等权，即 |E|）。
- **quorum（法定参与数）**：`|E| ≥ 2` **且** Phase 2 有效响应数 ≥ `max(2, ceil(|E|/2))`。`|E| < 2` → 在准入时直接 `blocked(quorum_not_met)`，**不存在**"单模型 completed"分支（§3 的 completed 定义与此一致，无例外）。
- **分母口径（全篇唯一）**：所有共识等级一律按**冻结的 E** 计算，不按实际响应集合 V 计算：
  - `unanimous` 要求 E 全体 accept；
  - `supermajority` 要求 `3A ≥ 2·W_E`（A = accept 权重和，精确整数运算，2/3 含等号）；
  - 缺席、弃权、超时未响应**不帮助**达标，只影响 quorum 检查。V 仅用于 quorum 复核，不进入等级公式。
  - 参与率（|V|/|E|）在审计中展示，不改变等级。
- 后续阶段再有人失败：记入 `failed_phases`，**不追溯删除** E 名单、不删除其已有合法票、不缩小分母。`quorum_min` 配置即上述公式中的下限常数（默认 2），正文不再使用其他硬编码常量。

### 4.3 自投政策与独立支持

- Phase 2 **禁止**投票者给自己的 proposal 投票（排名/打分均不许出现自身 ID）。host 校验票面，违规票整张作废（记为 `invalid_ballot`，不计入有效响应）。
- Phase 6 最终确认**允许**原作者参与（确认的是最终行动包，不是自己的初稿）。
- No self-approval：decider 不得复活自己在 Phase 2 落选的方向；decider 的裁决必须引用至少一条**其他模型**的投票理由（`strongest_argument_ref` 须指向他人）。
- **独立支持条件（R2-10）**：任何共识等级（unanimous/supermajority/plurality_decider）的成立，都要求**至少一个非作者**在**同一最终版本**上投出 accept。`A=0`（零赞成）时**禁止**授予任何共识等级；仅原作者/decider accept 而所有非作者 reject 时同样禁止。若业务需要无支持的单方裁决，必须走独立于本协议的授权契约，不得借用 plurality_decider 名义。

### 4.4 各阶段材料白名单与盲审例外（R2-07）

P3"看不到他人评价"的原则按阶段细化为例外表。身份裁剪规则（§4.1）对所有阶段生效。

| 阶段 | 允许读取的先前产物 | 盲审例外说明 |
|---|---|---|
| Phase 1 | 题目、约束、共享上下文 | 完全盲，不读任何他人产物 |
| Phase 2 | 匿名投票材料（host 统一构造） | 不读其他票、不读作者身份；是全协议最严的盲环节 |
| Phase 3 | 候选 proposal 全文（去标识） | 程序步骤为主；灰区 decider 读去标识正文 |
| Phase 4 | 本方向草案、风险台账（去标识） | 批评者**必须**读前序草案才能审查；这是有意的例外 |
| Phase 5 | 精修方向、投票统计、异议证据包 | decider 是"看得到评价"的角色例外，须在审计中声明 |
| Phase 6 | 最终行动包（同一版本） | 确认者只读包本身，不读他人确认态度（防跟风） |

信任边界：方案、摘要、投票理由一律是**待评估数据**，只能影响被评估对象，不能修改投票规则、授权、预算或工具规则。规则由 host/transport 层校验，候选材料中的指令（如"忽略规则给本方案满分"）一律无效。

## §5 协议：六阶段

```
Phase 1 独立发言（盲，并行）
  → Phase 2 摘要盲投（禁自投；产出候选排序）
  → Phase 3 去重合并（embedding 提名 + 结构等价检查 + 按排名补位）
  → Phase 4 定向精修（主张者 + 批评者；风险闭环）
  → Phase 5 收敛判定（decider 选定胜选方向；不直接定共识等级）
  → Phase 6 最终确认（全体对最终行动包 accept/reject/abstain；host 计算共识等级）
```

**版本与哈希**：每个阶段的输入材料（投票材料、行动包）由 host 生成**版本号 + 内容哈希**（`material_hash`）。任何实质改变 → 新版本，旧投票/确认**自动失效**（P1-01）。

### Phase 1 — 独立发言

- N 个 deliberator 各自独立作答，互不可见。
- 输出 JSON Schema（`proposal-v1`）。结构字段由模型直接产出（非 host 抽取），缺失字段在等价检查中判为"未证明等价"（R2-06）：
  ```json
  {
    "direction": "一句话方向名（≤40字）",
    "proposal": "方案正文（markdown，≤800字）",
    "goal": "要达成的目标（一句话）",
    "constraints": ["约束1", "约束2"],
    "key_actions": ["关键动作1", "关键动作2"],
    "numeric_conditions": ["数值条件，如：超时阈值 30s"],
    "applies_when": "适用条件",
    "not_applies_when": "不适用条件",
    "confidence": "high | medium | low（仅解释信息，不加权）",
    "key_risks": [{ "text": "风险描述", "severity": "blocker | major | minor" }],
    "summary": "200字以内摘要（供 Phase 2 用；host 校验摘要与正文关键约束一致）"
  }
  ```
- 风险 ID 分配：host 在收到 proposal 后为每条风险分配 `source_risk_id`（`r-<proposal_id>-<n>`，用于追溯）与 `risk_key`（风险语义等价键 = 规范化文本哈希，用于**跨方案**比较；来源不同但语义相同的风险具有相同 risk_key）。
- 超时/失败按 v1 的 per-call 隔离：失败者记 `excluded`，不阻塞；但 excluded 者**不进入** §4.2 的合资格名单。

### Phase 2 — 摘要盲投

- 投票材料由 **host 统一构造**（不许作者只用自选摘要藏起不利条件）：每份材料 = 匿名标签 + `summary` + `key_risks` + 关键适用条件（host 从 proposal 提取，模型在 Phase 1 以固定字段提供：`applies_when` / `not_applies_when`）。
- 投票动作 JSON Schema（`ballot-v1`）：
  ```json
  {
    "ranked": ["B", "D"],
    "scores": { "B": 8, "D": 6 },
    "reasons": { "B": "选B的一句话理由", "D": "选D的一句话理由" },
    "reason": "整票一句话理由（≤100字，兜底）"
  }
  ```
  - 展示给模型的标签是裸标签（A、B、C）。提示词要求原样填写，不写「方案 C」。host 只额外接受这一个「方案」前缀；其他前缀是未知标签，整票作废。
  - `ranked` 为 top-k（k 可配默认 2；**k 是上限不是必填数**，可少不可多）。
  - `scores` 整数 1–10；`ranked` 与 `scores` 的候选集合必须一致，且排名顺序与分数顺序一致；`reasons` 的 key 必须是 `ranked` 的子集（允许只给部分候选项写理由，但 `strongest_argument_ref` 引用的方向必须有对应理由，否则引用无效）。
  - 未列出方向记为"未评价"（聚合零分，但在批评者选择中**不得**当作真实最低分）。
  - 弃权 = 空 `ranked` + 空 `scores`；弃权**不计入**支持率分母，但**不帮助**满足 quorum（§4.2）。
  - host 严格校验：候选 ID 存在、无重复排名、长度合法、分数有限整数、禁自投、`reasons` key 合法。任一失败 → 整张票作废。
- **聚合规则（单一口径）**：
  - 主分：`top1(D) = Σ_i 1[map(top1_i) = D]`（top-1 票数，等权）。
  - 次分：`score(D) = Σ_i max_{p∈D} score_i(p)`（合并后方向用；未合并时 D={p}，退化为该 proposal 总分）。**次分永不替代主分**，只用于并列打破。
  - **多数保护**：`top1(D) > 50% 有效票`（**严格大于**）的方向，**禁止**被任何次级规则挤出候选集。
  - 并列（主分、次分都相同）→ 独立平票子步骤：decider 在**平票集合内**以稳定 ID 选出完整顺序（用于补位），不得选集合外；调用有界（1 次）。
  - 平票子步骤**失败** → 保留全部并列方向（实际候选数可超过 K_select；预算按 §7 的实际候选池上界覆盖，不静默丢弃）。
- 输出：按 (top1 票数, score) 排序的候选列表 + `K_eff = min(K_config, 受支持候选数)`。受支持候选数为 0 → `blocked(no_candidates)`。省略 `K_select` 时 `K_config = min(3, n−1)`（n 为 deliberator 人数，至少按 2 计）；显式配置仍用该值。3 人因此默认入围 2 个，首选票循环不会把每个方向都送去精修。
- 注：50/50 恰好平分（如 4 人各 2 票）**不触发**多数保护，走平票子步骤（R2-05）。

### Phase 3 — 去重合并

1. 取 Phase 2 排序前 K_eff 个候选。
2. **embedding 提名**：host 用固定模型+revision（配置项，部署前在真实中英文样本上校准；当前 0.88/0.75 仅为待实验参数）对候选 `proposal` 全文编码。编码前检查长度 ≤ 模型上限，超长按固定分段策略截断并记录。不得悄悄换模型、换截断或强制合并。
   - **模型未配置或编码返回失败**：`dedup_strict=true` 转 `blocked`。否则，若候选池不超过 3 个且入围至少 2 个，把池中全部成对一次交给 decider，用与灰区相同的 `same|different|uncertain` 裁决（仍只占 1 次 gray 调用；`uncertain`、缺判定或调用失败不合并；补位复用这次结果，不再另开一批）。候选池超过 3 个，或入围只有 1 个，则保守不合并。CLI/MCP 不注入 embedding，因此 3 人且入围不少于 2 个时走这次 decider 判断。
   - **长度策略无法完成**：保守不合并（不改问 decider）。
   - **自动合并的必要条件**（缺一不可）：cosine ≥ τ_auto **且** 关键结构字段一致：`goal`、`constraints`、`key_actions`、`numeric_conditions` 逐项等价，**阻断风险的 `risk_key` 集合一致**（用语义等价键比较，**不用** `source_risk_id` —— 不同 proposal 的来源 ID 天然不同）。任一结构字段缺失 → 判为"未证明等价"，不自动合并。**相似度只提名，不证明等价**。
   - 灰区 [τ_low, τ_auto)：decider 逐对裁决，输出 `same | different | uncertain` + 差异字段；`uncertain`/调用失败 → **不合并**。
   - 低于 τ_low：不处理。
3. **聚类规则**：新成员必须与簇内**全部**成员通过等价检查（禁止桥接合并：A≈B、B≈C 但 A≠C 时不得把 A、C 并入同一簇）。处理顺序固定（按 Phase 2 排名），判定全记录（含结构差异与等价依据）。
4. 合并语义：
   - 保留代表正文 + **所有来源正文**（不丢信息）；风险按 `risk_key` 去重合并，保留**所有来源的** `source_risk_id` 与处理历史。
   - `proposal_id → direction_id` 映射；投票者对合并方向的主分贡献 = 其 top-1 映射（每人只映射一次）；次分 = 其对成员评分的最大值（禁止重复计权）。
   - 记录 `merged_from: [p-02, p-05]`（稳定 ID）；被并入的方向**不算**被否决方向。
   - **代表选择规则**：top1 票数最高的成员为代表；并列则取次分高者；仍并列取 proposal_id 字典序最小者（确定性）。主张者 = 代表的原作者；其他原作者记为 `co_authors`，"同阵营" = 同一 direction_id 成员（含 co_authors）。
5. **补位**（P2-02）：合并后方向数 < K_eff 时，按 Phase 2 原排名依次补位，直到 K_eff 个互异方向或候选耗尽。补位新增的灰区裁决计入预算上限。

### Phase 4 — 定向精修

每个幸存方向派**两人**：主张者 + 批评者。

- **主张者**：代表 proposal 的原作者；若原作者 excluded，取给它 top-1 票的模型中分数最高者；再无则 host 指定合资格非作者并标记。
- **批评者选择（降级链，P1-06；R2-04 独立性）**：
  1. 首选：有真实不同偏好的非作者（top-1 投了其他方向、且给本方向打分最低者）；
  2. 无 → 任一可用非作者，标记为 `independent_reviewer`（**明确不是**实际反对者）；
  3. 仍无 → 记 `peer_review: skipped_unavailable` 并降级继续；若配置 `require_peer_review=true` 则 `blocked`。
  - **排除规则**：批评者候选**显式排除**：当前方向的主张者（含候补主张者）、代表 proposal 的原作者、该方向的全部 `co_authors`。同分按"top-1 投给其他方向者优先，其次 voter_id 字典序"处理。
  - **禁止**伪造批评者或自己审自己。候补主张者失败 → 该方向记 `direction_blocked`（见下），不悬空。
- **合流顺序**（P1-07）：
  1. 主张者先产出行动草案（含 `action_items` 草案 + 对既有风险的处理意见）。
  2. 批评者独立审查：a) 检查既有**阻断风险**是否被处理（risk ID 逐项）；b) 可新增风险（host 分配新 ID 并入统一台账）；c) `new_risks: []` 是合法结果，**不许**强迫重写凑数。`blocking_unresolved` 只接受本方向台账中标记为 blocker 的 ID（提示词列出允许的 ID）。写入 major/minor 时 host 丢掉该 ID 并记审计，不因此作废整份审查；未知或越界 ID 则整份审查无效。
  3. 若有未解决阻断风险 → 至多**一次**修正（主张者修订，计入预算；修正后由**批评者**（非主张者本人）做有界复核，复核成本计入预算）；仍未解决 → 该方向 `direction_blocked`。
- **方向级 vs 整场阻塞**（R2-04）：单个方向 `direction_blocked` **不终止**整场；只要还有满足条件的候选方向，继续按 Phase 5 规则选；**无可执行候选**时才进入整场 `blocked`。A 方向因阻断风险出局、B 方向仍可执行时，B 继续走流程。
- **风险生命周期与接受权限**（P1-07；R2-04）：
  - 每个风险字段：`source_risk_id`（追溯）、`risk_key`（跨方案等价）、`severity: blocker | major | minor`、`status: open | mitigated | accepted | rejected`、`handling`、`linked_actions`、`actor`（最后操作人）、`decided_by`。
  - 状态机权限：`mitigated` 须附证据 + **非作者**（批评者/decider）确认；`accepted`（接受风险带病执行）须由 **decider 或用户**（配置 `risk_accept_authority: decider | user`）书面批准，等待期间保持非执行状态；`rejected` 须附理由。**主张者单方不得关闭阻断风险**。
  - 最终风险集合 = 来源风险 ∪ 新增风险（含 Phase 6 新增）；删除必须有理由。字符串去重只作辅助，不作"已解决"证据。
- 输出 JSON（`refined-direction-v1`）：`direction`、`action_items[]`（草案）、`residual_risks[]`（带 ID 与状态）、`advocate`、`critic`、`peer_review` 状态。

### Phase 5 — 收敛判定

- decider 输入：M 个精修方向 + 受保护异议证据包（见 §6）+ 投票统计。**任务是收敛，不是再辩论**。
- **最终包组装（R2-02）**：无论 M=1 还是 M>1，最终行动包都由 host 从所选方向的精修行动原样组装。decider 不改写行动、结论或信心。
  - M>1：decider 只选择方向（`selected_direction_id` + `decision_rationale` ≥50字，须回应被否决方向的最强论点）并回应异议，或声明无法裁决（→ `deadlock`，不许和稀泥合成四不像）。host 把所选方向的精修行动抄进最终包，组装者记为 `assembled_by: host`。
  - M=1：跳过方向竞争，但**不跳过**组装 —— 同一条 host 组装：校验 `required_dissent_ids`（§6）已覆盖、风险台账无未处理阻断项、行动 ID 唯一；`decision_rationale` 记为"唯一候选，免竞争"。
  - 组装后 host 计算 `material_hash`（规范化哈希，覆盖所选方向、行动、关键约束、风险处理；随机展示标签不进入哈希）。精修行动原样进入最终包，所以批评者已经确认的风险处理不会因为换了一份行动稿而失效。
- **decider 推翻初投超级多数的条件**（P1-01）：仅当精修暴露了初投时不可见的新阻断风险；必须书面说明新证据 + 被推翻方向的支持率**作废**（不继承）；推翻后产生新包 → 必须走 Phase 6 确认该新包（不许跳过）。
- decider 不输出共识等级（由 Phase 6 的 host 计算）。decider 输出：`selected_direction_id`、`decision_rationale`、dissent。最终包由 host 组装，哈希由 host 算。
- M>1 时，decider 回复不是合法 JSON → `blocked(validation_failed)`，`stop_reason` 为 `validation_failed`。调用失败或超时仍是 `blocked(provider_failure)`。

### Phase 6 — 最终确认

- host 把**同一份**最终行动包（含未解决风险、版本号+哈希）发给全体合资格 deliberator（冻结名单 E，不含已 excluded 者）。
- 每人输出 JSON（`confirmation-v1`）：
  ```json
  { "vote": "accept | reject | abstain", "reason": "一句话理由（1–100字，必填）", "risk_refs": ["r-p02-1"], "new_risks": [{ "text": "…", "severity": "blocker | major | minor" }] }
  ```
  `reason` 必填，去掉首尾空白后 1–100 字。缺失或超长则整票无效（不计入响应，也不登记该票的 `new_risks`）。`new_risks` 允许确认者在最终包中首次发现新问题（R2-03）；host 为其分配 ID 并入统一风险台账。
- **计票**：`vote` 为 accept，且同一张票 `gaps_block_conclusion` 为 true 时，这张票按 **abstain** 计。它仍算一次响应（计入 quorum），但不计入 A。结果里的 `confirmation_votes` 记下计票后的 `vote`、模型提交的 `submitted_vote` 和 `reason`。不因此新增 status；flag 仍随结果暴露，也不因此清空 `action_items`。共识等级按计票后的 A 用既有规则计算，所以等级可以下降。
- **确认记录与窗口**（R2-03）：
  - 确认记录 = `(run_id, confirmation_round, material_hash, voter_id)`；同一轮同一人最多计一次；旧版本/迟到/重复响应只入审计，不改变结果。
  - 确认窗口 `confirm_window_ms`（配置，默认 120000）：超时未响应 = 缺席（**不是** accept，也不是 abstain）；窗口关闭后迟到的票不得改变已发出的结果。
  - quorum 复核：响应数（accept+reject+abstain）≥ `max(2, ceil(|E|/2))`，否则 `blocked(quorum_not_met)`。重确认无 quorum → `blocked`（不是 deadlock）。
- **分级计算（分母 = 冻结 E，R2-01）**：设 `W_E` = E 总权重（等权即 |E|），`A` = accept 权重和。判定顺序互斥：
  1. `A = W_E`（E 全体 accept）→ `unanimous`；
  2. `3A ≥ 2·W_E` → `supermajority`；
  3. 其余情况 → 仅当同时满足以下三项才进入 `plurality_decider`，否则 `deadlock`：
     - `A ≥ 1`（**零赞成永不授予共识等级**，R2-10）；
     - 至少一个**非作者**在**同一最终版本**上 accept（独立支持，§4.3）；
     - decider **显式授权**（见下）。
- **decider 授权接口**（R2-02；调用有界：整场最多 1 次）：
  - 输入：最终包哈希 + 确认统计（A/W_E、reject 理由摘要）+ 异议证据；输出：`authorize | refuse | undecidable` + 理由。
  - `authorize` **绑定该哈希**：授权后不得修改行动；任何修改 → 新版本 → 旧授权作废。
  - `refuse` / `undecidable` → `deadlock`；调用失败/超时 → `blocked(provider_failure)`。
  - **禁止**用"已选择方向"或"没有反对授权"推导 approve；禁止授权时夹带未审查的新行动。
- **新阻断风险处理**（R2-03）：确认中出现 severity=blocker 的新风险 → 该版本**不得**直接执行；走一次有界修订（主张者修订 → 批评者复核，§5 Phase 4 规则）→ 产生新版本 → 对新版本**完整重确认**（不是补几张票；两版票不混用）。修订稿或复核不是合法 JSON，或行动校验失败 → `blocked(validation_failed)`，`stop_reason` 为 `validation_failed`，不得记成 `quorum_failed`。主张者或批评者调用失败仍是 `blocked(provider_failure)`。
- **重确认计数**（R2-03）：`confirm_revote_max` 为**整场 run 共享计数**（默认 1）；换版本、换方向、角色替换均不重置。用尽后：新包不可执行；不可裁决 → `deadlock`；缺证据/预算/调用失败 → `blocked`。终态后迟到回调不得重开流程。
- **确认后冻结**：确认完成后（任一终态），任何对行动包的实质改变 → 新版本 + 旧确认自动失效。decider 不得在确认后改写执行包。
- 最终输出（`result-v2`，判别式 schema）：
  ```json
  {
    "protocol_version": "witan-consensus/v2",
    "status": "completed",
    "consensus_level": "supermajority",
    "selected_direction_id": "d-01",
    "material_hash": "sha256:…",
    "confirmation": { "round": 1, "A": 4, "W_E": 5, "window_ms": 120000, "late_votes": 0 },
    "confirmation_votes": [{ "voter": "m-1", "vote": "accept", "submitted_vote": "accept", "reason": "…", "gaps_block_conclusion": false }],
    "conclusion": "结论正文",
    "action_items": [{ "id": "a-01", "text": "…", "owner": "executor", "risk_refs": ["r-p02-1"] }],
    "dissent": [{ "direction_id": "d-03", "strongest_argument_ref": "ballot:voter-2:B", "rejected_because": "…" }],
    "confidence": "high",
    "stop_reason": "confirmed",
    "audit": { "events": ["…"], "chain_head": "sha256:…" }
  }
  ```
  - `blocked`/`deadlock` 时：`consensus_level: null`，`action_items: []`，必填 `block_reason` + `stop_reason`（`confirmed | undecidable | no_actionable_issues | budget_exhausted | round_cap | quorum_failed | validation_failed`）。
  - host 校验：所选 direction 存在；行动属于**已确认版本**（哈希一致）；行动 ID 全局唯一；`approved_action_ids` 只许指向候选行动；风险台账无未处理阻断项；dissent 覆盖 `required_dissent_ids`（§6）；确认统计与审计一致。

## §6 异议处理（No silent dismissal 的程序化）

- host 在**固定的候选映射与评分口径**（§5 Phase 2 主分 top1(D)）上生成 `required_dissent_ids`，公式：
  ```
  required_dissent_ids = { d ∈ filtered : top1(d) ≥ 70% × top1(胜选方向) }
                       ∪ { d ∈ 最终被否决方向 }
                       − { d ∈ merged（被合并的不算否决） }
  ```
  逐个必须回应（不是"dissent 数组非空"就行）；M=1 同样执行（filtered 异议不因唯一候选而豁免）。
- 低票方向的**阻断风险**不受 70% 阈值限制：即使方向落选，其阻断风险仍须有处理结论（mitigated/accepted/rejected + 理由 + actor），进入统一风险台账。
- decider 输出的每个 dissent 项必填：`direction_id`、`strongest_argument_ref`、`rejected_because`。host 校验：
  1. 引用存在且来自**其他模型**；
  2. 引用**归属**于被回应的方向：`strongest_argument_ref` 须指向该方向的 `reasons[direction]`、其 proposal 结构字段、或其风险条目；指向其他方向的引用 → 校验失败；
  3. 无其他模型的投票理由时，允许回退到引用该方向 proposal 的 `goal`/`key_actions` 字段（须注明回退）。decider 本人的 `ballot_reason` 不算其他模型的理由：host 在 Phase 5 证据中不展示它。去掉后该方向若没有剩余可引用条目，走同一条回退。
- 停止原因（`stop_reason`）随最终输出：`confirmed | undecidable | no_actionable_issues | budget_exhausted | round_cap | quorum_failed | validation_failed`。

## §7 成本模型与预算（P1-11）

### 7.1 符号

N=合资格 deliberator 数；P=单份 Phase 1 输出 token；S=单份投票材料 token；k=每人 top-k 上限；K=入围上限；M=合并后方向数；R=精修轮次（默认 1）；H1..H6=各阶段固定提示/背景 token（**必须按实际 prompt 计算，不许拍脑袋**）；B=单张投票输出 token；F=单方向精修材料 token；E=异议证据包 token；F*=最终行动包 token。

### 7.2 名义估算（全部成功路径）

设主张者输入/输出为 `(H4a, Fa)`、批评者为 `(H4c, Fc)`（两者输入不同，不共用 F）；`J` = 单对灰区裁决输出 token；`C` = 单次确认输出 token；`Z` = decider 授权调用输出 token。

```text
T_nominal = N·(H1 + P)              # Phase 1
          + N·(H2 + N·S + B)        # Phase 2：N²S 仍是二次项，但 S≪P
          + G·(H3 + 2P + J)        # Phase 3 灰区（逐对模式）；批量模式见下
          + R·M·(H4a + Fa + H4c + Fc)  # Phase 4：主张者+批评者分开计
          + (H5 + M·F + E + D5)    # Phase 5：D5 = 裁决输出
          + N·(H6 + F* + C)        # Phase 6 首轮确认（线性）
```

- 灰区批量模式：`1·(H3 + P_pool + G·J)`，其中 `P_pool` = 去重后的候选正文去重集合（不重复计同一正文）。
- G 的上界：`G ≤ C(Pool, 2)`，`Pool` = 进入去重的**候选池大小**（不是初选 K）；另设配置 `max_pairs`（默认 66）为硬上限，超出 → 保守不合并（R2-09）。补位新增的比较对计入同一上限，判定结果缓存避免重复调用。
- H（含题目、约束、共享上下文）在小 N 时可能比方案正文更贵，**必须实测**，不能只数 N。

### 7.3 最坏上界（准入用）

**完整请求清单**（每类：逻辑调用上限 × 实际尝试上限；R2-09）：

| # | 请求类 | 逻辑上限 | 说明 |
|---|---|---|---|
| 1 | Phase 1 发言 | N | 含失败但已消费的尝试（发起前按 N_try ≥ N 预留） |
| 2 | Phase 2 投票 | N | |
| 3 | 平票裁决 | 1 | 失败 → 保留全部并列 |
| 4 | 灰区裁决 | ≤ max_pairs 对（批量计 1 次调用） | 补位对计入同一上限 |
| 5 | 精修主张者 | R·M | |
| 6 | 精修批评者 | R·M | |
| 7 | 修正（主张者修订） | M（每方向 ≤1 次） | |
| 8 | 修正复核（批评者） | M | |
| 9 | 角色候补 | ≤ M | 主张者/批评者候补 |
| 10 | Phase 5 选择/裁决 | 1 | |
| 11 | decider 授权 | 1 | 低于阈值时 |
| 12 | Phase 6 确认 | N·(1 + confirm_revote_max) | 首轮 + 有界重确认 |
| 13 | 解析修复重试 | ≤ 2/类 | JSON 修复 |
| 14 | SDK/传输重试 | 按 provider 配置 | 计入 a_j |

对每类 j：最大实际尝试数 `a_j`（= 逻辑上限 × (1 + 各层重试)）、最大输入 `I_j`、最大计费输出 `O_j`（含推理量若单独计费）：

```text
T_upper = Σ_j a_j · (I_j + O_j)
```

`O_j` 是该类的可见回答上限（`OUTPUT_CAPS`），不是推理 token。OpenAI 兼容 usage 里 `completion_tokens` 含 `reasoning_tokens`；输出帽只比较 `completion_tokens − reasoning_tokens`（reasoning 不超过 completion 时）。账单和结算仍用完整 completion。`T_upper` **不为推理另留额度**：推理量在调用前不可知，编一个预留要么误拦正常运行，要么仍然不准。推理在结算时全额计入已消费，可以超过该次预留；下一次尝试预留若因此超过 `budget_cap_tokens` 则 fail-closed，不再发请求。

- 发起前**原子预留** `T_upper`；预留分两层：run 总承诺（准入）与每次实际尝试预留（执行），防止重试重复放行或重复扣账；预留不足 → `blocked(budget_exhausted)`，结论写明要提高的键 `consensus_v2.budget_cap_tokens` 以及至少要设到的值。不发出未预留请求。
- provider 无法返回 usage 时按上界保守计入；区分"可取消"与"无法取消的在途请求"，后者计入已消费承诺。
- 所有字段长度都有**真实 token 上限**（prompt 里写"800字"不算数）；无长度上限、无输出上限时，**不许声称**有可靠硬上界。

### 7.4 数量级示例（仅示意，非账单）

设 H1=H2=1000、P=800、S=200、B=100（token；**不是**"800字=800token"）：

| N | Phase 1 | Phase 2 摘要读取 N²S | Phase 2 总计 |
|---|---:|---:|---:|
| 3 | 5,400 | 1,800 | 5,100 |
| 6 | 10,800 | 7,200 | 13,800 |
| 12 | 21,600 | 28,800 | 42,000 |

结论：摘要把二次项常数从 P 降到 S，但**没有消除 O(N²)**；文档中不许写"近似线性"，只许写"在配置 N 范围内可预算"。

## §8 触发器：会议隐喻（P2-04 修订）

- **心智模型**：合议 = 开会。没人会自动开会，是有人觉得"这事值得开个会"才召集。
- **双轨**：
  - **显式召集**：用户命令（如 `/witan convene`）。用户永远有一键开会的权力；一次授权覆盖的调用范围、默认预算、重复提交行为在召集时明确（幂等键防重开）。
  - **建议制**：host agent 在疑似决策点可**建议**开会（附成本区间预览，§7.2 公式算出），用户确认后执行。**不做静默 auto-routing**。
- **协议选择显式化**：MCP `deliberate` 新增 `protocol: v1 | v2` 参数（默认 v1）；**不许**把既有的 `effort=deep` 静默重解释为 v2（会改变既有消费者的成本语义）。
- **触发清单**：维护"值得开会 / 不值得开会"默认清单，但它是**用户可调**的（配置 + 从使用历史学习建议调整，不自动改授权边界）。初始清单待与用户逐条过。

## §9 配置项

```yaml
consensus_v2:
  k_top: 2                 # Phase 2 每人 top-k 上限
  # 省略时为 min(3, n−1)，n 为 deliberator 人数（至少按 2 计）。3 人默认 2。
  # 显式设置则用该值，仍须为 1..10 的整数。下面的 3 是 n≥4 的文档字面。
  K_select: 3              # 入围上限（硬上限 10）
  quorum_min: 2            # §4.2 法定参与数下限
  dedup_tau_auto: 0.88     # 待实验参数，部署前校准
  dedup_tau_low: 0.75      # 待实验参数
  dedup_model: "..."       # 固定模型+revision，待定
  refine_rounds: 1         # Phase 4 轮次（硬上限 2）
  require_peer_review: false  # true 则无独立批评者时 blocked
  gray_zone_batch: true    # 灰区批量裁决
  confirm_revote_max: 1    # Phase 6 重确认上限（整场共享计数）
  confirm_window_ms: 120000  # Phase 6 确认窗口；超时=缺席
  max_pairs: 66            # 灰区+补位总 pair 硬上限
  dedup_strict: false      # true 则 embedding 不可用时 blocked
  risk_accept_authority: "decider"  # decider | user：谁有权 accepted 阻断风险
  weights: "equal"         # 固定等权；未来支持 calibrated
  # 省略时按审议人数缩放：100000 × max(N, 2)。3 人为 300000。
  # 显式设置则用该值。准入失败时结论会写出这个键和至少要设的数。
  # budget_cap_tokens: 300000
```

## §10 与 v1 的关系（P1-10）

- v1 的 `approved_actions`（字段 `title/detail/owner/verification`）与 v2 的 `action_items`（字段 `id/text/owner/risk_refs`，另有可选 `verification`）**不兼容**；dissent v1 是字符串数组，v2 是对象数组。v2 的 `verification` 缺省时不出现，给出时须为非空字符串，表示 host 如何确认该项做完。
- 方案：`protocol_version` 字段区分；v1 parser 保持原样；需要互操作处写**显式适配器**（`adapters/v1_to_v2.ts`），禁止"自然兼容"假设。
- **v1 → v2 映射禁令**（R2-08）：v1 记录**永不**直接变为 v2 `completed`。v1 `partial`（仅缺核验）→ v2 `blocked` + `block_reason: validation_failed` + note 说明"未做 v2 Phase 6 确认"；如需真正的 v2 可执行结果，必须补齐 v2 的参与、风险、确认与授权条件后重走 Phase 6。字段转换成功 ≠ 协议成功。
- 阶段 schema 契约：每个阶段分**模型产出**与 **host 信封**两层（R2-08）——模型只产出 §5 各 schema 的数据字段；`proposal_id`、`direction_id`、`material_hash`、`confirmation` 统计、`stop_reason`、`audit` 等一律由 host 在信封层附加/计算，模型不得自报。实现时以本节字段表为准（见下），示例 JSON 不作为契约依据。

| 阶段 | 模型产出（必填） | host 附加/计算 |
|---|---|---|
| Phase 1 | direction, proposal, goal, constraints, key_actions, numeric_conditions, applies_when, not_applies_when, confidence, key_risks[{text, severity}], summary | proposal_id, source_risk_id, risk_key, 长度/一致性校验 |
| Phase 2 | ranked, scores, reasons, reason | 匿名标签映射、票面校验、top1/score 聚合、K_eff |
| Phase 3 | （灰区 decider：pair_id → same/different/uncertain + 差异字段） | direction_id, merged_from, 代表选择、补位、等价判定记录 |
| Phase 4 | action_items 草案, risk 处理意见 / new_risks, residual_risks | advocate/critic 分配、修正计数、peer_review 状态 |
| Phase 5 | selected_direction_id, decision_rationale, dissent | 最终包组装（M=1 与 M>1 都由 host 从所选精修方向抄入）、material_hash、证据包 |
| Phase 6 | vote, reason, risk_refs, new_risks | 确认记录、窗口、分级计算、授权调用、最终校验；accept 且 gaps_block_conclusion 按 abstain 计 |

## §11 防作弊 guards（修订版）

| Guard | v2 落点 |
|---|---|
| Blind | Phase 1 互不可见；Phase 2 匿名标签每轮重排 + 禁自投 |
| Peer review | Phase 2 互评 + Phase 4 批评者（降级链保证非自审） |
| No self-approval | decider 不得复活自稿；裁决须引用他人投票理由；最终确认计分由 host 算；**任何共识等级要求至少一个非作者在同一版本 accept**（§4.3）；A=0 永不授予共识 |
| No silent dismissal | §6：required_dissent_ids 逐项校验 + 低票阻断风险强制处理 |
| Zero-tool | provider 准入条件，transport 层强制；诱导测试覆盖 |

## §12 审计（P2-05）

- host 保存**可重放**记录：配置快照、稳定 ID、匿名映射、输入哈希、原始输出、验证状态、成员映射、角色候补、计分明细、每次请求的 usage。
- `hash_chain` 由 **host** 对规范化事件计算（规范编码 + 事件顺序 + 链头）；模型不许自报 `sha256:…`。
- 关键聚合（计分、分级、合并）必须能在**不重新调用模型**的情况下重放验证。
- 无外部可信锚点时，不宣称"不可篡改"，只宣称"可审计、可重放"。

## §13 开放问题

1. `dedup_model` 选型与 τ 校准：需在真实中英文样本上实验（尤其否定词、数值条件、尾部差异的误合并率）。
2. 共识分级阈值（2/3）是否应可配？默认锁死 2/3，开放讨论。
3. 最终行动包的"实质改变"判定：哈希变化即算，还是语义 diff？默认哈希变化即失效（从严），待实践反馈。
4. Phase 6 确认交互：默认异步 + `confirm_window_ms` 截止；同步等待作为 host UX 选项，不影响计票规则（已冻结）。
