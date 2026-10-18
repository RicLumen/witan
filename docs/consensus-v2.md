# witan 合议协议 v2（设计稿）

> 状态：设计评审第二轮（2026-10-18）。v1 = 盲审轮 → 交叉质询 → 总结 → 核验 → 判定（已实现，`src/deliberation/`）。
> v2 目标：在模型数量增长时仍可控 token 成本，让多模型**达成共识**而非仅仅"辩论过"。
> 评审历史：GPT-6.1-sol max 第一轮评审（`REVIEW-CONSENSUS-V2.md`）提出 11 P1 / 5 P2，本稿已全部处理。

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

## §4 身份、资格与匿名

### 4.1 稳定身份

- host 为每个 proposal 分配稳定 `proposal_id`（如 `p-01`）；展示给模型的匿名标签（A/B/C/D）**每次调用随机重排**，标签→ID 映射只存在 host 审计层。
- 投票者、作者、角色（主张者/批评者）的真实身份同样只存 host；进入模型 prompt 前剥离作者名、角色名及可回推身份的字段。

### 4.2 合资格名单与 quorum（投票前冻结）

- 在 Phase 2 开始前，host 冻结合资格 deliberator 名单 `E`（Phase 1 成功产出合法 proposal 者）。
- **quorum（法定参与数）**：`|E| ≥ 2` **且** Phase 2 有效响应数 ≥ `max(2, ceil(|E|/2))`。后续阶段再有人失败，**不得通过缩小基数来提高共识等级**（分母按冻结名单计）。
- 降级规则：若有效 deliberator 只剩 1 人，本次合议标记为**单模型结果**（`consensus_level: null`，`status: completed`，`note: single_model`），**禁止**使用任何多模型共识标签。
- 权重：默认**等权**（P2-01：关闭未经校准的自报置信度加权；confidence 只作解释信息展示）。权重在投票轮开始前固定，归属到投票者 ID。

### 4.3 自投政策

- Phase 2 **禁止**投票者给自己的 proposal 投票（排名/打分均不许出现自身 ID）。host 校验票面，违规票整张作废（记为 `invalid_ballot`，不计入有效响应）。
- Phase 6 最终确认**允许**原作者参与（确认的是最终行动包，不是自己的初稿）。
- No self-approval：decider 不得复活自己在 Phase 2 落选的方向；decider 的裁决必须引用至少一条**其他模型**的投票理由（`strongest_argument_ref` 须指向他人）。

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
- 输出 JSON Schema（`proposal-v1`）：
  ```json
  {
    "direction": "一句话方向名（≤40字）",
    "proposal": "方案正文（markdown，≤800字）",
    "confidence": "high | medium | low（仅解释信息，不加权）",
    "key_risks": ["风险1", "风险2"],
    "summary": "200字以内摘要（供 Phase 2 用，模型自己写；host 校验摘要与正文关键约束一致）"
  }
  ```
- 超时/失败按 v1 的 per-call 隔离：失败者记 `excluded`，不阻塞；但 excluded 者**不进入** §4.2 的合资格名单。

### Phase 2 — 摘要盲投

- 投票材料由 **host 统一构造**（不许作者只用自选摘要藏起不利条件）：每份材料 = 匿名标签 + `summary` + `key_risks` + 关键适用条件（host 从 proposal 提取，模型在 Phase 1 以固定字段提供：`applies_when` / `not_applies_when`）。
- 投票动作 JSON Schema（`ballot-v1`）：
  ```json
  { "ranked": ["B", "D"], "scores": { "B": 8, "D": 6 }, "reason": "一句话理由（≤100字）" }
  ```
  - `ranked` 为 top-k（k 可配默认 2；**k 是上限不是必填数**，可少不可多）。
  - `scores` 整数 1–10；`ranked` 与 `scores` 的候选集合必须一致，且排名顺序与分数顺序一致；未列出方向记为"未评价"（聚合零分，但在批评者选择中**不得**当作真实最低分）。
  - 弃权 = 空 `ranked` + 空 `scores`；弃权**不计入**支持率分母，但**不帮助**满足 quorum（§4.2）。
  - host 严格校验：候选 ID 存在、无重复排名、长度合法、分数有限整数、禁自投。任一失败 → 整张票作废。
- **聚合规则（单一口径，消除 P1-03 反例）**：
  - 方向得分 = 其 top-1 票数（等权计）。**排序只用 top-1 票数**；总分（scores 求和）仅作并列时的次级排序。
  - **多数保护**：达到 `top-1 ≥ 50% 有效票` 的方向，**禁止**被任何次级规则挤出候选集。
  - 并列（top-1 票数与总分都相同）→ 进入独立平票子步骤：decider 在**平票集合内**以稳定 ID 选择，不得选集合外；调用有界（1 次）；失败则保留全部并列方向（M 增大，不静默丢弃）。
- 输出：按 (top-1 票数, 总分) 排序的候选列表 + `K_eff = min(K_config, 受支持候选数)`。受支持候选数为 0 → `blocked(no_candidates)`。

### Phase 3 — 去重合并

1. 取 Phase 2 排序前 K_eff 个候选。
2. **embedding 提名**：host 用固定模型+revision（配置项，默认待定，部署前在真实中英文样本上校准；当前 0.88/0.75 仅为待实验参数）对候选 `proposal` 全文编码。编码前检查长度 ≤ 模型上限，超长按固定分段策略截断并记录。
   - **自动合并的必要条件**（缺一不可）：cosine ≥ τ_auto **且** 关键结构字段一致（目标、约束、执行动作、数值条件、阻断风险 ID 集合）。**相似度只提名，不证明等价**。
   - 灰区 [τ_low, τ_auto)：decider 逐对裁决，输出 `same | different | uncertain` + 差异字段；`uncertain`/调用失败 → **不合并**。
   - 低于 τ_low：不处理。
3. **聚类规则**：新成员必须与簇内**全部**成员通过等价检查（禁止桥接合并：A≈B、B≈C 但 A≠C 时不得把 A、C 并入同一簇）。处理顺序固定（按 Phase 2 排名），判定全记录。
4. 合并语义：
   - 保留代表正文 + **所有来源正文**（不丢信息）；`key_risks` 取并集（风险 ID 去重）。
   - `proposal_id → direction_id` 映射；投票者对合并方向的贡献 = 其对成员评分的**最大值**（每人每方向只贡献一次权重，禁止重复计权）。
   - 记录 `merged_from: [p-02, p-05]`（稳定 ID）；被并入的方向**不算**被否决方向。
   - 主张者 = 代表 proposal 的原作者；其他原作者记为 `co_authors`，"同阵营" = 同一 direction_id 成员。
5. **补位**（P2-02）：合并后方向数 < K_eff 时，按 Phase 2 原排名依次补位，直到 K_eff 个互异方向或候选耗尽。补位新增的灰区裁决计入预算上限。

### Phase 4 — 定向精修

每个幸存方向派**两人**：主张者 + 批评者。

- **主张者**：代表 proposal 的原作者；若原作者 excluded，取给它 top-1 票的模型中分数最高者；再无则 host 指定合资格非作者并标记。
- **批评者选择（降级链，P1-06）**：
  1. 首选：有真实不同偏好的非作者（top-1 投了其他方向、且给本方向打分最低者）；
  2. 无 → 任一可用非作者，标记为 `independent_reviewer`（**明确不是**实际反对者）；
  3. 仍无 → 记 `peer_review: skipped_unavailable` 并降级继续；若配置 `require_peer_review=true` 则 `blocked`。**禁止**伪造批评者或自己审自己。
- **合流顺序**（P1-07）：
  1. 主张者先产出行动草案（含 `action_items` 草案 + 对既有风险的处理意见）。
  2. 批评者独立审查：a) 检查既有**阻断风险**是否被处理（risk ID 逐项）；b) 可新增风险；c) `new_risks: []` 是合法结果，**不许**强迫重写凑数。
  3. 若有未解决阻断风险 → 至多**一次**修正（主张者修订，计入预算）；仍未解决 → `blocked` 或升级交用户裁决（配置项）。
- **风险生命周期**（P1-07）：每个风险有稳定 ID（`r-<proposal_id>-<n>`），字段：`severity`、`status: open | mitigated | accepted | rejected`、`handling`（处理说明）、`linked_actions`。最终风险集合 = 来源风险 ∪ 新增风险；删除/驳回必须有理由。字符串去重只作辅助，不作"已解决"证据。
- 输出 JSON（`refined-direction-v1`）：`direction`、`action_items[]`（草案）、`residual_risks[]`（带 ID 与状态）、`advocate`、`critic`、`peer_review` 状态。

### Phase 5 — 收敛判定

- decider 输入：M 个精修方向 + 受保护异议证据包（见 §6）+ 投票统计。**任务是收敛，不是再辩论**。
- M=1：直接进入 Phase 6。M>1：decider 选择其一，或声明无法裁决（→ `deadlock`，不许和稀泥合成四不像）。
- **decider 推翻初投超级多数的条件**（P1-01）：仅当精修暴露了初投时不可见的新阻断风险；必须书面说明新证据 + 被推翻方向的支持率**作废**（不继承）。
- decider 不输出共识等级（由 Phase 6 的 host 计算），只输出：`selected_direction_id`、`decision_rationale`（≥50字，须回应被否决方向的最强论点）、`final_action_package`（带新 `material_hash`）。

### Phase 6 — 最终确认（新增，P1-01）

- host 把**同一份**最终行动包（含未解决风险、版本号+哈希）发给全体合资格 deliberator（名单见 §4.2，不含已 excluded 者）。
- 每人输出：`accept | reject | abstain` + `risk_refs`（引用的风险 ID，可空）。
- host 计算（权重在 Phase 2 前已固定）：
  - 设 V = accept/reject 响应集合（abstain 另记，不计入 W）；W = Σ(V 权重)，A = Σ(accept 权重）。
  - quorum 复核：|V| ≥ §4.2 的有效响应门槛，否则 `blocked(quorum_not_met)`。
  - 全体 accept 且 W>0 → `unanimous`；`3A ≥ 2W`（2/3 含等号，精确整数运算）→ `supermajority`；其余 → 仅当 decider 明确批准（` plurality_decider`，须附理由）否则 `deadlock`。
  - 判定顺序互斥：`unanimous` → `supermajority` → `plurality_decider`，依次判断。
- **确认后冻结**：确认完成后，任何对行动包的实质改变 → 新版本 + 旧确认**自动失效**，必须重走 Phase 6（有界：最多 1 次重确认，仍失败 → `deadlock`）。decider 不得在确认后改写执行包。
- 最终输出（`result-v2`，判别式 schema）：
  ```json
  {
    "protocol_version": "witan-consensus/v2",
    "status": "completed",
    "consensus_level": "supermajority",
    "selected_direction_id": "d-01",
    "material_hash": "sha256:…",
    "conclusion": "结论正文",
    "action_items": [{ "id": "a-01", "text": "…", "owner": "executor", "risk_refs": ["r-p02-1"] }],
    "dissent": [{ "direction_id": "d-03", "strongest_argument_ref": "ballot:voter-2", "rejected_because": "…" }],
    "confidence": "high",
    "audit": { "events": ["…"], "chain_head": "sha256:…" }
  }
  ```
  - `blocked`/`deadlock` 时：`consensus_level: null`，`action_items: []`，必填 `block_reason`。
  - host 校验（P1-10）：所选 direction 存在；行动属于**已确认版本**（哈希一致）；行动 ID 全局唯一；`approved_action_ids` 只许指向候选行动（decider 不得夹带未审查行动）；风险处理满足策略；dissent 覆盖 `required_dissent_ids`（见 §6）。

## §6 异议处理（No silent dismissal 的程序化）

- host 在**固定的候选映射与评分口径**上生成 `required_dissent_ids`：所有"被否决方向"中，得分 ≥ 胜选者 70% 的方向**逐个**必须回应（不是"dissent 数组非空"就行）。
- 低票方向的**阻断风险**不受票数保护阈值限制：即使方向落选，其阻断风险仍须有处理结论（mitigated/accepted/rejected + 理由）。
- 区分三类：`merged`（被合并，不算否决）、`filtered`（Phase 2 落选）、`rejected`（最终被否决）；decider 的证据包含每类的论点、风险、投票理由原文引用（稳定 ID）。
- decider 输出的每个 dissent 项必填：`direction_id`、`strongest_argument_ref`（指向真实投票理由）、`rejected_because`。host 校验引用存在且来自其他模型。

## §7 成本模型与预算（P1-11）

### 7.1 符号

N=合资格 deliberator 数；P=单份 Phase 1 输出 token；S=单份投票材料 token；k=每人 top-k 上限；K=入围上限；M=合并后方向数；R=精修轮次（默认 1）；H1..H6=各阶段固定提示/背景 token（**必须按实际 prompt 计算，不许拍脑袋**）；B=单张投票输出 token；F=单方向精修材料 token；E=异议证据包 token；F*=最终行动包 token。

### 7.2 名义估算（全部成功路径）

```text
T_nominal = N·(H1 + P)            # Phase 1
          + N·(H2 + N·S + B)      # Phase 2：N²S 仍是二次项，但 S≪P
          + G·(H3 + 2P + J)       # Phase 3 灰区，0 ≤ G ≤ K(K−1)/2
          + 2·R·M·(H4 + F)        # Phase 4
          + (H5 + M·F + E)        # Phase 5
          + N·(H6 + F*)           # Phase 6 最终确认（线性）
```

- G 建议批量裁决：一次调用返回 `pair_id → verdict` 映射，而不是 G 次调用。
- H（含题目、约束、共享上下文）在小 N 时可能比方案正文更贵，**必须实测**，不能只数 N。

### 7.3 最坏上界（准入用）

对每类请求 j：最大实际尝试数 `a_j`（含 SDK/包装层重试）、最大输入 `I_j`、最大计费输出 `O_j`（含推理量若单独计费）：

```text
T_upper = Σ_j a_j · (I_j + O_j)
```

- 发起前**原子预留** `T_upper`；provider 无法返回 usage 时按上界保守计入。
- 预算耗尽 → 禁止新请求；区分"可取消"与"无法取消的在途请求"，后者计入已消费承诺。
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
  K_select: 3              # 入围上限（硬上限 10）
  quorum_min: 2            # §4.2 法定参与数下限
  dedup_tau_auto: 0.88     # 待实验参数，部署前校准
  dedup_tau_low: 0.75      # 待实验参数
  dedup_model: "..."       # 固定模型+revision，待定
  refine_rounds: 1         # Phase 4 轮次（硬上限 2）
  require_peer_review: false  # true 则无独立批评者时 blocked
  gray_zone_batch: true    # 灰区批量裁决
  confirm_revote_max: 1    # Phase 6 重确认上限
  weights: "equal"         # 固定等权；未来支持 calibrated
  budget_cap_tokens: 200000
```

## §10 与 v1 的关系（P1-10）

- v1 的 `approved_actions`（字段 `title/detail/owner/verification`）与 v2 的 `action_items`（字段 `id/text/owner/risk_refs`）**不兼容**；dissent v1 是字符串数组，v2 是对象数组。
- 方案：`protocol_version` 字段区分；v1 parser 保持原样；需要互操作处写**显式适配器**（`adapters/v1_to_v2.ts`），禁止"自然兼容"假设。
- v1 的 `completed/partial/blocked` 状态映射到 v2 `status` 时：`partial` → 按缺失部分分别映射（缺行动 → blocked(no_candidates)；仅缺核验 → completed + note）。

## §11 防作弊 guards（修订版）

| Guard | v2 落点 |
|---|---|
| Blind | Phase 1 互不可见；Phase 2 匿名标签每轮重排 + 禁自投 |
| Peer review | Phase 2 互评 + Phase 4 批评者（降级链保证非自审） |
| No self-approval | decider 不得复活自稿；裁决须引用他人投票理由；最终确认计分由 host 算 |
| No silent dismissal | §6：required_dissent_ids 逐项校验 + 低票阻断风险强制处理 |
| Zero-tool | provider 准入条件，transport 层强制；诱导测试覆盖 |

## §12 审计（P2-05）

- host 保存**可重放**记录：配置快照、稳定 ID、匿名映射、输入哈希、原始输出、验证状态、成员映射、角色候补、计分明细、每次请求的 usage。
- `hash_chain` 由 **host** 对规范化事件计算（规范编码 + 事件顺序 + 链头）；模型不许自报 `sha256:…`。
- 关键聚合（计分、分级、合并）必须能在**不重新调用模型**的情况下重放验证。
- 无外部可信锚点时，不宣称"不可篡改"，只宣称"可审计、可重放"。

## §13 开放问题

1. `dedup_model` 选型与 τ 校准：需在真实中英文样本上实验（尤其否定词、数值条件、尾部差异的误合并率）。
2. Phase 6 的用户体验：全体确认是同步等待还是异步？超时未确认者按 abstain 计还是阻塞？
3. 共识分级阈值（2/3）是否应可配？默认锁死 2/3，开放讨论。
4. 最终行动包的"实质改变"判定：哈希变化即算，还是语义 diff？默认哈希变化即失效（从严），待实践反馈。
