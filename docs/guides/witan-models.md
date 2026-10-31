---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-21
applies_to: release/v0.4
---

# Spec：`witan models` 模型发现 + 多选参与者

> 本 spec 对应 [ROADMAP](../../ROADMAP.md)「尚未实现的产品工作」第 1 项；思考强度部分落实路线图「模型思考强度可调」一条（原生档位透传设计，2026-10-20 定稿）的发现与配置侧。
> 评审：astra（medium）R1，9 条意见（4 P1 / 4 P2 / 1 P3）已全部并入本版。

## 目标

provider 登录/API 配好后，一条命令列出每家可用模型（含可用性与审议准入状态），用户多选组成合议参与者集合并落盘到配置。这是本地软件本体的核心 UX。

## 核心概念（R1 P1-1 补）

- **连接档案（source）**：一组连接设置 = transport + endpoint（base_url）+ 凭据引用（未展开的 `${ENV_VAR}` 或 key 引用）。当前配置没有独立的 provider 注册表，连接档案从**已有 participant 条目**派生：每个已有 participant 的连接设置即一个 source，id 取该 participant 名。
- **候选（candidate）**：从某个 source 发现的一个模型，尚未写入配置。
- **激活（activation）**：把候选写入 participants 并指派到 roles 的动作。与「保存候选」严格分离（见下）。

## 范围

- `witan models`：按 source 列出可用模型（发现层）
- 多选：交互式（需 TTY）或 `--models` 非交互直传；分两步——保存候选为 participant、激活到 roles
- 模型能力目录：随包元数据，标注原生 `reasoning_effort` 选项等；只做**标注富化**，不是白名单
- 配额：新建 participant 继承其 source 的 `quota_group`（R1 P1-3）

## 非目标

- 网关适配：magpie 本地预设已以 openai-compatible 形态落地（S2）。它不是 `gateway` transport，也不等于生产接入已锁定；锁定条件见 [生产就绪验收](../protocols/unified-api-access.md#uaa-lock-criteria)。cc-switch 式聚合仍不在本 spec 内
- MCP `list_models` 工具：后续项，本期只做 CLI
- 自建 key 管理、key 明文落盘：凭据只以引用形式存在于配置
- 会话式 GUI：不做
- `reasoning_effort` 的**运行时请求编码**（把档位真正发给各 provider）：属于路线图「思考强度」本项，本 spec 只做发现展示、配置字段、存储与校验；CLI 须如实标注该预设在运行时编码落地前不生效——运行时编码已由路线图第 7 项按 [reasoning-effort-runtime](../protocols/reasoning-effort-runtime.md) 落地（v0.6），保存提示与下文标注已同步更新为运行时语义
- 跨进程的剩余额度断言：配额账本是进程内的，本命令不承诺读到其他进程的实时余额（R1 P1-3）

## 设计

### 发现层（R1 P2-6 重写）

每个 transport 实现统一的发现接口，返回**带类型的结果**，按 source 隔离失败（一家失败不影响其他家）：

结果状态：`ok`（枚举成功）/ `no_auth`（如 Gemini 403、OpenAI 401）/ `enumeration_unavailable`（403/404/405 等枚举不可用，回落目录已知模型并标注「未实时验证」）/ `error`（网络/超时，带原因）。发现全程**零生成调用**，不消耗生成配额。枚举成功 ≠ 可生成，输出中分开标注。

| transport | 发现方式 |
| --- | --- |
| `openai-compatible` | `GET /models` |
| `gemini-api` | SDK models-list（REST，不走生成 ping） |
| `codex-cli` / `claude-code` | 无可靠枚举接口：用能力目录列出已知模型，标注「目录数据，未实时验证」 |
| `mock` | 固定列表，离线测试用 |

### 模型能力目录（R1 P3-9 修正）

- 位置：随包静态数据（如 `src/models/catalog.ts`），按 `transport + model id` 索引
- 字段：`reasoning_effort_options`（原生档位列表，如 GPT 的 low/medium/high/xhigh/max/ultra、Gemini 的三档；不支持则为空，**未知则标 unknown，与「不支持」区分**）、`free_tier`（按 source/账号维度判断：yes/no/unknown，模型本身不单独决定免费与否）
- 发现结果 = 实时枚举结果 **∪** 目录标注富化；枚举到目录外的新模型照常列出，只是无标注

### 保存候选与激活（R1 P1-2、P2-7 重写）

1. **保存**：选中的候选写为 participant 条目，继承 source 的连接设置（endpoint + 凭据引用，**不展开**）与 `quota_group`；同名/别名冲突按「source 名 + 模型」复合 id 消解（如 `gpt-main/gpt-6.1-sol`），保证选择 id 无歧义（R1 P1-1）。
2. **激活**：显式动作（交互确认或 `--activate`）。激活必须：更新 `roles.deliberators`、解析齐全部必需角色（decider/summarizer/verifier 的指派或沿用）、对**完整配置**做一次校验，通过才落盘。
3. **准入**：未通过零工具准入的 participant（如 CLI transport）**可以保存为候选，但禁止激活**到任何角色；交互与非交互路径行为一致，并有测试断言 v1/v2 绝不经被禁 transport 生成。

### 思考强度（配置侧）

- participant 新增可选字段 `reasoning_effort`；交互选择时展示该模型目录中的原生选项供选档，存**原生值**（如 `xhigh`），不做归一化映射
- 配置加载/切换模型时校验档位是否在原生选项内；无效则告警 + 回落该模型默认档，不硬传、不静默
- 与协议开销参数 `effort`（轮数）在命名与输出上明确区分

### 配置写入（R1 P1-4 重写）

- 编辑**原始 YAML 源文件**（文本/AST 级），不序列化 `loadConfig()` 的展开结果——`${ENV_VAR}` 引用、注释、未涉及字段**逐字节保留**
- 写入流程：内存中完成修改 → 全量校验 → 临时文件 + 原子替换；失败/取消时原文件完好无损
- 支持 `-c/--config <path>` 指定配置文件（与 deliberate/doctor 一致）

### CLI 行为（R1 P2-8 补齐）

- 默认（无写参数）= **只读列表模式**：只列出，不写配置
- 交互多选需 TTY；非 TTY 且未给 `--models` 时只列表并以明确提示退出
- `--models <source/model,...>` 非交互保存；`--activate` 随附激活
- `--json` 输出机器可读结果（结构在实现时定版并写入 guide）
- 退出码：全部 source 失败 = 非零；部分失败 = 零但输出标注

## 验收标准

1. 配置两个 API source（openai-compatible + gemini-api）时无报错列出两家模型；一家 `no_auth` 时明确标注且另一家不受影响；发现过程零生成调用
2. 保存 ≥2 个候选后，激活更新 `roles.deliberators` 为所选集合；用带脚本化结构回复的测试夹具（非普通 mock 固定文本）验证 `deliberate` 以**实际被调用的 participant id** 跑完一轮
3. 配置写入前后 diff 只包含目标 participants/roles；`${ENV_VAR}` 引用保持未展开原文；写入失败或中途取消时原文件字节不变
4. 新 participant 继承 source 的 `quota_group`；两个同源别名共享较严的限额（沿用现有调度器语义测试）
5. 目录内模型的原生 `reasoning_effort` 选项在输出中可见；存入无效档位时加载给出告警 + 回落，不崩溃；目录外模型显示 unknown 而非「不支持」
6. 未准入 participant 可保存、激活被拒（交互/非交互一致），且有断言其不产生任何生成调用
7. 同一 model id 出现在两个不同 source（不同 endpoint/账号）时，选择 id 无歧义、可分别保存与激活
8. 离线回归：mock transport 全流程可测；新增单测覆盖目录富化、配置源级写入、档位校验、准入拒绝、配额继承

## 实现说明（v0.4 落地）

- 代码：`src/models/{catalog,discovery,command}.ts`、`src/config/edit.ts`；CLI 为 `witan models [--json] [--interactive] [--models <source>/<model>[@<effort>],...] [--activate]`。默认只读列表，写操作必须显式给 `--models` 或 `--interactive`（实现评审 P2-6）。
- 配置写入为**源码范围拼接**（按 YAML 节点 range 定点修改）：未触及段落逐字节保留；已存在 participant 只 patch `model`/`reasoning_effort` 字段（`system_prompt` 等无关字段不动）；档位在加载时统一校验，无效值告警并从生效配置剔除、不回写文件（实现评审 P1-3/P2-4/P2-5）。
- participant id 规则：仅当选择的是 source 自己配置的 model 时复用 source id，其余一律 `<source>-<model>` 后缀；派生 id 被异连接占用或批次内碰撞一律报错拒绝（实现评审 P1-1/P1-2）。
- `--json` 输出结构（定版）：

```json
{
  "sources": [{
    "source": "relay", "transport": "openai-compatible",
    "status": "ok | no_auth | enumeration_unavailable | error",
    "detail": "可选说明",
    "admitted_zero_tool": true,
    "free_tier": "yes | no | unknown",
    "models": [{ "model": "gpt-6.1-sol", "verified": true,
                 "reasoning_effort_options": ["low", "medium", "high", "xhigh", "max", "ultra"],
                 "note": "可选" }]
  }],
  "saved": ["participant-id"],
  "roles": { "deliberators": ["..."], "decider": "...", "summarizer": "...", "verifier": "..." },
  "warnings": ["..."]
}
```

`reasoning_effort_options` 为 `null` 表示目录未知（≠ 不支持），`[]` 表示已核实不支持。`saved`/`roles`/`warnings` 仅在发生保存时出现。
- 退出码：全部 source 发现失败（error/no_auth）时非零；部分失败为零且逐条报告。
- `reasoning_effort` 预设已在运行时生效：运行准备时按最终构造模型重新解析，有编码通道的 transport 将其编码进生成请求（无效值省略、目录外值告警并照发、无编码通道时生成前明确报错）；运行报告（MCP 作业 `runtime_metadata`、CLI 开跑汇总与报告配置小节）显示请求值与有效值。实现见 [reasoning-effort-runtime](../protocols/reasoning-effort-runtime.md)；命令在存入档位时提示上述语义，并注明其与合议协议的 `effort` 轮数参数相互独立。
