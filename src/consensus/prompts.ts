/**
 * 共识协议 v2 各阶段 prompt 模板。
 *
 * 对应 docs/protocols/consensus-v2.md §5。所有需要模型输出 JSON 的阶段都要求
 * ```json fenced block；host 负责校验（§10 模型产出/host 信封分离）。
 * 每段 prompt 首行带机器可识别的阶段标记（[witan-v2:...]），便于
 * 测试与审计定位，不影响模型理解。
 */

/** Phase 1 独立发言（盲）。 */
export function PHASE1_PROMPT(topic: string): string {
  return `[witan-v2:phase-1-proposal]
你是多模型合议中的一位独立审议者。请针对以下议题独立给出你的方案。
你看不到其他审议者的发言；请只表达你自己的判断。

议题：
${topic}

要求：输出 JSON（放在 \`\`\`json 代码块中），字段如下——
{
  "direction": "一句话方向名（≤40字）",
  "proposal": "方案正文（markdown，≤800字）",
  "goal": "要达成的目标（一句话）",
  "constraints": ["约束1", "约束2"],
  "key_actions": ["关键动作1", "关键动作2"],
  "numeric_conditions": ["数值条件，如：超时阈值 30s"],
  "applies_when": "适用条件",
  "not_applies_when": "不适用条件",
  "confidence": "high|medium|low（你对自己方案的信心，仅作参考）",
  "key_risks": [{"text": "风险描述", "severity": "blocker|major|minor"}],
  "summary": "200字以内摘要（供其他审议者投票用，必须如实反映方案的约束与风险，不得隐藏不利条件）"
}
只输出 JSON 代码块，不要其他解释。`;
}

export interface BallotMaterial {
  label: string;
  summary: string;
  keyRisks: string;
  appliesWhen: string;
  notAppliesWhen: string;
}

/** Phase 2 摘要盲投。materials 已匿名化；ownLabel 是投票者自己的标签（prompt 中会明确禁止投自己）。 */
export function PHASE2_PROMPT(topic: string, materials: BallotMaterial[], ownLabel: string, kTop: number): string {
  const blocks = materials
    .map(
      (m) =>
        `--- ${m.label} ---\n摘要：${m.summary}\n关键风险：${m.keyRisks}\n适用条件：${m.appliesWhen}\n不适用条件：${m.notAppliesWhen}`
    )
    .join('\n\n');
  return `[witan-v2:phase-2-ballot]
你是多模型合议中的一位审议者。请阅读以下匿名方案摘要并投票。
规则（必须遵守）：
- 方案标签是匿名的，你看不到作者是谁，也看不到其他人的投票；
- **禁止给自己投**：标签 ${ownLabel} 是你自己的方案，不得出现在你的排名或打分中；
- 排名、打分和理由的键必须是材料标题里的裸标签（如 B），原样抄写，不要加「方案」前缀；
- 最多选 ${kTop} 个（top-k 上限，可少不可多）。

议题：
${topic}

候选方案：
${blocks}

要求：输出 JSON（放在 \`\`\`json 代码块中）——
{
  "ranked": ["B", "D"],           // 裸标签，按偏好排序，最多 ${kTop} 个
  "scores": {"B": 8, "D": 6},     // 整数 1..10；ranked 与 scores 必须覆盖相同候选集合，且排名顺序与分数顺序一致
  "reasons": {"B": "选择它的一句话理由"},  // 可选，但建议为每个选项写；键同样是裸标签
  "reason": "整票一句话理由（≤100字）"
}
只输出 JSON 代码块，不要其他解释。`;
}

function ADVOCATE_OUTPUT_FORMAT(direction: string): string {
  return `要求：输出 JSON（放在 \`\`\`json 代码块中）——
{
  "direction": "${direction}",
  "action_items": [{"id": "a-01", "text": "行动描述", "owner": "executor", "risk_refs": ["风险ID"], "verification": "如何确认这项做完（可选，没有就不写这个字段）"}],
  "risk_handling": [{"risk_id": "风险ID", "handling": "如何处理/缓解", "linked_actions": ["a-01"]}],
  "new_risks": [{"text": "你在细化中发现的新风险", "severity": "blocker|major|minor"}]
}
行动 ID 在本方向内唯一（a-01, a-02…）。verification 可选：给出时写如何确认该项做完；不给就省略该字段。risk_handling 必须覆盖上方"已知风险"中的每一条
阻断风险；new_risks 没有发现时给空数组（合法）。只输出 JSON 代码块。`;
}

/** Phase 4 主张者：产出行动草案。 */
export function ADVOCATE_PROMPT(topic: string, direction: string, proposalText: string, risks: string): string {
  return `[witan-v2:phase-4-advocate]
你是某合议方向的主张者。请把以下方案完善成可执行的行动草案。

议题：${topic}
方向：${direction}
方案正文：
${proposalText}

已知风险（必须逐项给出处理意见）：
${risks}

${ADVOCATE_OUTPUT_FORMAT(direction)}`;
}

/** Phase 4 批评者：独立审查。blockerIds 是本台账中 severity 为 blocker 的 ID，写入允许列表。 */
export function CRITIC_PROMPT(
  topic: string,
  direction: string,
  draftActions: string,
  riskLedger: string,
  independent: boolean,
  blockerIds: readonly string[],
): string {
  const allowed = blockerIds.length > 0 ? blockerIds.join('、') : '（无）';
  return `[witan-v2:phase-4-critic]
你是某合议方向的批评者${independent ? '（独立审查者：你并未反对该方向，请做中立审查）' : ''}。请审查以下行动草案。

议题：${topic}
方向：${direction}
行动草案：
${draftActions}

风险台账（含既有风险的处理意见）：
${riskLedger}

任务：
1. 逐项检查既有**阻断风险**是否被真正处理（只看字符串去重不算，必须看处理意见是否实质覆盖）；
2. 可以提出**新的**实质性风险；如果没有新增， new_risks 返回空数组——这是合法结果，不许为了凑数编造。

blocking_unresolved 只能填写上方风险台账中标记为 [blocker/…] 的 ID。
当前允许的阻断风险 ID：${allowed}
major、minor，以及不在上述列表中的 ID，都不得写入。没有未解决的阻断风险时返回空数组。

要求：输出 JSON（放在 \`\`\`json 代码块中）——
{
  "blocking_unresolved": ["仍未解决的阻断风险 ID，且必须来自上方允许列表"],
  "new_risks": [{"text": "新风险描述", "severity": "blocker|major|minor"}],
  "verdict": "pass|needs_fix"
}
只输出 JSON 代码块。`;
}

/** Phase 4 修正：主张者修订。 */
export function FIX_PROMPT(topic: string, direction: string, criticVerdict: string, draftContent = ''): string {
  return `[witan-v2:phase-4-fix]
你是某合议方向的主张者。批评者提出了以下未解决问题（本轮修正机会）：

议题：${topic}
方向：${direction}
批评意见：
${criticVerdict}

当前方案与行动草案：
${draftContent}

请输出修订后的完整行动草案。
${ADVOCATE_OUTPUT_FORMAT(direction)}`;
}

/** 有界风险处置：完整风险文本、共享约束与当前行动均为待评估材料。 */
export function RISK_DISPOSITION_PROMPT(
  topic: string,
  material: string,
  risks: string,
  mayAccept: boolean
): string {
  return `[witan-v2:risk-disposition]
请对当前非执行草案中的 open 阻断风险给出书面处置。批准前不可执行。
议题及共享约束：${topic}

当前方向、来源条件与完整行动草案：
${material}

待处置风险（完整正文及已有处理证据）：
${risks}

规则：
- 未入选、缺少 risk_refs、risk_key 不同均不是不适用证据。必须结合完整风险文本、共享约束和当前行动判断。
- rejected 只适用于已明确证明不影响当前行动的风险，reason 和 evidence 必须写明适用范围及不适用依据；已被行动引用或与本方向风险同 key 的风险不得以不适用为由拒绝。
- ${mayAccept ? '你具有书面接受权限，可用 accepted 批准带风险执行，必须说明理由。' : '你没有接受风险的权限，不得输出 accepted。'}
- 无法证明不适用且没有合法批准时，保留 open，省略该项。不得用 pass 或空泛的“已处理”关闭风险。
- 不得改变行动；本次处置只对所示草案版本有效。

仅输出 JSON 代码块：
\`\`\`json
{"risk_decisions":[{"risk_id":"风险ID","decision":"accepted|rejected","reason":"书面理由","evidence":"rejected 必填的不适用证据"}]}
\`\`\``;
}

/** Phase 5 decider 选择（M>1）。R-04：dissent 三字段在 schema 中显式要求；
 * 不要求为胜者写 dissent；filtered 阈值按实际胜者票数由 host 在选择后精确计算。 */
export function DECIDER_SELECT_PROMPT(
  topic: string,
  directions: { id: string; direction: string; actions: string; top1: number; score: number }[],
  dissentEvidence: string,
  filteredCandidates: { id: string; top1: number }[]
): string {
  const blocks = directions
    .map((d) => `--- 方向 ${d.id}：${d.direction}（top-1 票数 ${d.top1}，评分 ${d.score}）---\n${d.actions}`)
    .join('\n\n');
  const filteredList = filteredCandidates.length > 0
    ? filteredCandidates.map((f) => `- ${f.id}（top-1 票数 ${f.top1}）`).join('\n')
    : '（无）';
  return `[witan-v2:phase-5-select]
你是合议的判定人（decider）。你的任务是收敛，不是再辩论：从以下精修方向中选择其一，
或在确实无法裁决时明确声明。

议题：${topic}

候选方向：
${blocks}

异议证据（去标识；引用格式 ev:<方向ID>:<类型>:<编号>，如 ev:d-02:reason:1）：
${dissentEvidence}

潜在受保护异议（初投被过滤的方向；其 top-1 票数达到你所选胜者 70% 即必须回应）：
${filteredList}

规则：
- 不许把多个方向"和稀泥"合成一个四不像；
- 如需推翻初投的超级多数方向，仅当精修暴露了初投时不可见的新阻断风险，并书面说明新证据；
- decision_rationale ≥50字，必须回应被否决方向的最强论点；
- dissent 数组必须覆盖以下两类（少一项即校验失败），且**不得包含你选中的方向**：
  ① 你未选中的每个候选方向；
  ② 上方"潜在受保护异议"中 top-1 票数 ≥ 0.7 × 你所选方向 top-1 票数的方向；
  host 将在你选择后按实际胜者票数精确计算 required 集合并校验覆盖；
- 每个 dissent 项的 strongest_argument_ref 必须是上方证据中真实存在的引用，
  且必须归属被回应的方向（引用其他方向的论点视为无效），引用须来自其他模型的投票理由，
  不得引用你自己的发言；无投票理由时可回退引用该方向 proposal 的 goal/key_actions 字段（须注明"回退引用"）。
- 你只选择方向、写 decision_rationale、回应异议。最终行动包由 host 从你所选方向已经精修的行动原样组装；不要改写行动、结论或信心。

要求：输出 JSON（放在 \`\`\`json 代码块中）——
{
  "selected_direction_id": "方向ID",
  "decision_rationale": "选择理由（≥50字，回应被否决方向最强论点）",
  "dissent": [
    {"direction_id": "d-02", "strongest_argument_ref": "ev:d-02:reason:1", "rejected_because": "回应其最强论点的处置理由"}
  ],
  "risk_decisions": [{"risk_id": "风险ID", "decision": "accepted|rejected", "reason": "书面理由", "evidence": "rejected 必填的明确不适用证据"}],
  "undecidable": false,
  "undecidable_reason": "仅当无法裁决时填写"
}
risk_decisions 可选：仅当你被授权接受/拒绝阻断风险时填写，每项须有书面理由。
只输出 JSON 代码块。`;
}

/** Phase 5 平票子步骤：decider 在平票集合内排序。 */
export function TIEBREAK_PROMPT(topic: string, tiedIds: string[]): string {
  return `[witan-v2:phase-5-tiebreak]
你是合议的判定人。以下方向在投票中完全并列（top-1 票数与评分都相同），请给出它们的顺序。

议题：${topic}
并列方向 ID（只能从中选择，不得选集合外）：${tiedIds.join(', ')}

要求：输出 JSON（放在 \`\`\`json 代码块中）——
{"ordered_ids": ["id1", "id2", ...]}
必须恰好包含上述全部 ID，每个一次。只输出 JSON 代码块。`;
}

/** 灰区裁决材料：去标识的完整结构字段 + 风险集合（R-16：无静默截断）。 */
export interface GrayPairMaterial {
  pairId: string;
  a: {
    directionId: string;
    goal: string;
    constraints: string[];
    keyActions: string[];
    numericConditions: string[];
    blockers: string[];
    text: string;
  };
  b: {
    directionId: string;
    goal: string;
    constraints: string[];
    keyActions: string[];
    numericConditions: string[];
    blockers: string[];
    text: string;
  };
}

/** Phase 3 灰区裁决（批量）：pair_id -> verdict + 差异/等价依据（R-16）。 */
export function GRAY_ZONE_PROMPT(pairs: GrayPairMaterial[]): string {
  const fmtSide = (s: GrayPairMaterial['a']) =>
    [
      `目标：${s.goal}`,
      `约束：${s.constraints.join('；') || '（未声明）'}`,
      `关键动作：${s.keyActions.join('；') || '（未声明）'}`,
      `数值条件：${s.numericConditions.join('；') || '（未声明）'}`,
      `阻断风险：${s.blockers.join('；') || '（无）'}`,
      `正文：\n${s.text}`,
    ].join('\n');
  const blocks = pairs
    .map((p) => `--- PAIR ${p.pairId} ---\n方案A（${p.a.directionId}）：\n${fmtSide(p.a)}\n\n方案B（${p.b.directionId}）：\n${fmtSide(p.b)}`)
    .join('\n\n');
  return `[witan-v2:phase-3-gray]
你是合议的判定人。请判断以下每对方案是否"实质相同"（目标、约束、执行动作、数值条件、
阻断风险都一致才算相同；措辞相近但执行语义不同算不同）。

${blocks}

要求：输出 JSON（放在 \`\`\`json 代码块中）——
{
  "verdicts": {"${pairs[0]?.pairId ?? 'pair-1'}": "same|different|uncertain"},
  "diff_fields": {"${pairs[0]?.pairId ?? 'pair-1'}": ["goal", "numeric_conditions"]}
}
对每一对都给出 same|different|uncertain；diff_fields 列出你判定不同/不确定的差异字段
（可空；same 时应为空数组）。不确定时选 uncertain（我们宁可不合并）。
只输出 JSON 代码块。`;
}

/** Phase 6 最终确认。 */
export function CONFIRM_PROMPT(
  topic: string,
  packageText: string,
  materialHash: string,
  risks: string
): string {
  return `[witan-v2:phase-6-confirm]
你是多模型合议的参与者。请对以下**最终行动包**表态（这是同一版本，哈希 ${materialHash}）。

议题：${topic}
最终行动包：
${packageText}

未解决风险：
${risks}

规则：
- 你只能看到这个包本身，看不到其他人的表态；
- 如在包中首次发现新问题，可在 new_risks 中登记（severity 只能是 blocker|major|minor）；
- risk_refs 引用你表态所依据的风险 ID（可空）。
- 如关键信息缺失（简报或材料不足以支撑结论），在 information_gaps 中列出缺口而非猜测，并将 gaps_block_conclusion 置 true（结论不可信）；缺口不成立时返回空数组，不要为凑数编缺口。
- accept 且 gaps_block_conclusion 为 true 时，host 按弃权计票（不计赞成）。
- reason 必填，1–100 字，说明你为什么投这一票。

要求：输出 JSON（放在 \`\`\`json 代码块中）——
{
  "vote": "accept|reject|abstain",
  "reason": "一句话理由（1–100字）",
  "risk_refs": ["风险ID"],
  "new_risks": [{"text": "新风险描述", "severity": "blocker|major|minor"}],
  "information_gaps": [{"question": "缺失的信息（问句）", "why_needed": "为什么缺了它结论不可信", "suggested_source": "建议取材方向（可选）"}],
  "gaps_block_conclusion": false
}
只输出 JSON 代码块。`;
}

/** Phase 6 decider 授权（低于阈值时，整场最多 1 次）。 */
export function AUTHORIZE_PROMPT(
  topic: string,
  packageHash: string,
  stats: string,
  dissent: string,
  packageText = '',
  openRisks = ''
): string {
  return `[witan-v2:phase-6-authorize]
你是合议的判定人。最终确认未达到超级多数门槛，需要你明确表态。

议题：${topic}
最终行动包哈希：${packageHash}（授权绑定该哈希；授权后不得修改行动，任何修改都会使授权作废）
最终行动包：
${packageText}

开放风险台账：
${openRisks}

确认统计：${stats}
异议摘要：${dissent}

要求：输出 JSON（放在 \`\`\`json 代码块中）——
{
  "verdict": "authorize|refuse|undecidable",
  "reason": "理由（≥30字）"
}
- authorize：你明确批准按此包执行；
- refuse：你拒绝批准；
- undecidable：你无法裁决。
禁止用"已选择方向"或"没有反对"推导批准。只输出 JSON 代码块。`;
}
