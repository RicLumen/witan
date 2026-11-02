---
type: spec
status: implemented
owner: RicLumen
last_verified_at: 2026-10-21
applies_to: release/v0.4
---

# Spec：Provider preset 目录

> 实现注记（2026-10-21）：已按本 spec 落地——`src/models/presets.ts`（目录/完整性/实例化/列表命令）、`witan models --preset` 分发（command.ts，发现之前、含原配置预检：结构合法 + 首文档 version 受支持，绝不隐性激活）、`witan presets` 命令。astra 两轮评审（R1 5 P2/2 P3、R2 定点复查关 6/7 + version 边角）全部关闭。346 测试通过。

> 本 spec 对应 [ROADMAP](../../ROADMAP.md)「尚未实现的产品工作」第 2 项。前置：`witan models`（第 1 项）已实现——source（连接档案）从已有 participant 派生、发现/保存/激活三段分离。本 spec 只补「第一个 source 从哪来」：让用户不必手写 endpoint/key/model 即可新增连接。
> 评审：astra（medium）R1，8 条意见（1 P1 / 5 P2 / 2 P3）已全部并入本版。

## 目标

内置一份主流 provider 的连接模板目录（preset）：用户选一个 preset，一条命令即在配置里生成对应的 source participant 骨架（transport + endpoint + 凭据引用），随后走既有的 `witan models` 发现→多选→激活流程，不再手写 YAML 连接段。

## 核心概念

- **preset（连接模板）**：witan 内置的静态模板 = `{ id, name, transport, base_url?, api_key_env?, note? }`。preset 不是 participant，也不是注册表条目：实例化是**一次性拷贝**——生成的 participant 是普通条目，配置里不留 `preset` 出处字段，之后与手写条目完全同权、可任意改。
- **实例化（instantiate）**：把 preset 拷成一个新 participant（即新 source），id 默认取 preset id，可用 `--as` 改名。只写连接字段（transport / base_url / api_key 引用），**不写 model**（模型由发现决定）、**不写 roles**（激活是 models 的职责）、**不写 quota/free_tier**（账号维度调优，用户按自己账号情况补，preset 的 note 里给指引）。
- **凭据只写引用**：`api_key_env` 是环境变量名，落盘恒为未展开的 `${NAME}` 文本，沿用配置写入的防展开规则（源级拼接、校验后原子替换）。preset 本身不含任何密钥值，也不提供录入/存储密钥的 UX。凭据落盘共三种形态（验收按形态分别断言）：API preset = `${ENV}` 引用；本地 preset = 占位字面值（非密钥，见设计）；CLI 订阅 preset = 无 api_key 字段。

## 范围

- `src/models/presets.ts`：内置 preset 目录（数据 + 完整性校验 + 实例化）。
- `witan presets` 命令：列出内置 preset（表格 / `--json`）。
- `witan models --preset <id> [--as <name>]`：实例化一个 preset 为新 source participant 并落盘；落盘后打印下一步（运行 `witan models` 发现并选择模型）。
- 首批 preset（见下表）；每个 preset 的 endpoint/认证方式必须是公开可核实的事实。

## 非目标

- **网关预设**（cc-switch 式聚合端点）：ROADMAP 第 6 项，原生路径扎实后再做；magpie 网关预设已于 S2（2026-10-26）以本地 preset 形态落地（见下表），cc-switch 式聚合仍不在本 spec 内。
- 密钥录入、校验与存储 UX（如交互式粘贴 key、连通性试连）：实例化后用既有 `doctor`/`models` 发现验证即可，本 spec 不新做。
- 用户自定义 preset 文件（`~/.witan/presets.yaml` 之类）：v1 只内置；确有需求再立项。
- 发现/保存/激活语义的任何变更；preset 生成的 source 与手写 source 在后续流程中不可区分。

## 首批 preset

| id | name | transport | base_url | api_key_env | 备注 |
| --- | --- | --- | --- | --- | --- |
| `codex` | ChatGPT（Codex CLI 订阅） | codex-cli | — | — | 需本机已登录 Codex CLI；CLI transport 不满足零工具准入，只能作候选来源 |
| `codex-responses` | ChatGPT（官方 Responses） | openai-responses | origin `https://api.openai.com` | `mode: unknown`，直到 `witan auth login` 或 `witan auth add-api-key` 把声明改成 `credential` / bearer | wire `responses`，profile `openai-responses-v1`，`generation: responses`，`visibility: direct`，`pool_state: unknown`。不写模型、roles、占位 key、`receipt_source`。不读 `~/.codex` |
| `claude-code` | Claude（Claude Code CLI 订阅） | claude-code | — | — | 同上，需本机已登录 Claude Code |
| `gemini-aistudio` | Google AI Studio（Gemini API） | gemini-api | —（官方端点，transport 不接受 base_url） | `GOOGLE_API_KEY` | 免费层实测某 AI Studio 项目约 5 RPM / 20 RPD（2026-10，按模型/项目而异，以账号实际限额为准）；免费层用户自行补 `quota`/`quota_group`/`free_tier: true` |
| `gemini-generate` | Gemini API（官方 streamGenerateContent） | gemini-generate | origin `https://generativelanguage.googleapis.com` | `mode: unknown`，直到 `witan auth add-api-key` 或导入 `gemini-oauth` 后改成 `credential` / bearer | wire `gemini`，profile `gemini-generate-content-v1`，`generation: gemini`，`visibility: direct`，`pool_state: unknown`。不写模型、roles、占位 key、`receipt_source`。不接 Vertex，不读 `~/.gemini` |
| `openai` | OpenAI API | openai-compatible | `https://api.openai.com/v1` | `OPENAI_API_KEY` | — |
| `deepseek` | DeepSeek API | openai-compatible | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` | 思考档位目录暂未收录其模型，发现时显示 unknown（≠ 不支持） |
| `anthropic` | Anthropic API（兼容端点） | openai-compatible | `https://api.anthropic.com/v1` | `ANTHROPIC_API_KEY` | witan 无原生 anthropic-api transport（明确不支持），走其 OpenAI 兼容端点 |
| `ollama` | Ollama（本地） | openai-compatible | `http://localhost:11434/v1` | —（占位，见设计） | 默认本地服务不验 key；当前 provider 要求非空 key，故落盘占位字面值 |
| `lmstudio` | LM Studio（本地） | openai-compatible | `http://localhost:1234/v1` | —（占位，同上） | 默认本地服务未开启认证时忽略 key；若服务端开启了 token 认证，把占位值改成 `${LM_STUDIO_API_KEY}` 引用 |
| `magpie` | Magpie 网关（本地订阅转 API） | gateway | origin `http://127.0.0.1:3425`（连接，不是 `/v1` 基址） | 本机 `auth.mode: none`；其它地址为 `unknown`，用既有 `witan auth add-api-key` 加 bearer | 需本机 magpie 进程开着。写入 `connections` + 四态 auth + `transport: gateway` 的 source，不写占位 `api_key`，不读 magpie 配置文件。模型名是网关名；没有单独的 astra 处理。发现是 origin 上的 `GET /v1/models`。配额与 `X-Magpie-*` 头按 magpie 所报展示，池状态保持未知，不推断 `quota_group`。旧的 openai-compatible 条目仍能加载。生产锁定见 [生产就绪验收](../protocols/unified-api-access.md#uaa-lock-criteria)；本预设不是生产批准 |

## 设计

### 数据与完整性

`PRESETS: ProviderPreset[]` 静态数据。完整性由单测兜底（验收 5）：transport 必须是 loader 支持的集合；`gemini-api` 不得带 base_url（其 provider 构造即拒绝）；base_url 为 https，例外仅 localhost/127.0.0.1 的 http；`api_key_env` 匹配 `/^[A-Z][A-Z0-9_]*$/`；id 唯一。preset id 与 `--as` 名称共用一套 id 语法：`/^[A-Za-z0-9][A-Za-z0-9_.-]*$/`（选择语法占用了 `/`、`,`、`@`，故禁用；loader 本身只要求非空，语法约束在本命令层）。

### 实例化

```
witan models --preset gemini-aistudio [--as gemini-2]
```

**前置条件（R1 P1）**：配置文件必须已存在（先 `witan init`），且实例化是纯追加——写入通道 `writeConfigAtomic` 校验的是**编辑后的完整配置**（含既有 roles 的完整性）。若既有配置本身不合法（如 roles 悬空），实例化会以该校验错误失败、文件不变；本命令**绝不**为通过校验去改 roles 或自动激活。无文件时报错并指向 `witan init`（与 models 保存路径同一行为）。

1. **模式分发在发现之前**：`--preset` 是独立模式，进入命令先处理实例化，不跑发现（零 lister/生成调用）。互斥规则：与 `--models`、`--activate`、`--interactive` 任一同用即报错（`--interactive` 本身能保存+激活，不只是 `--activate`）；`--as` 无 `--preset` 时报错（孤儿参数）；`-c` 照常生效。`--preset --json` 合法，输出 `{ created, preset, participant }`；magpie 另带 `connections` 与 `auth`。
2. 查 preset；不存在 → 报错并列出可用 id。
3. 定 participant id：`--as` 优先，否则 preset id；须过 id 语法。id 已存在于配置 → 报错（不覆盖、不 patch；改名用 `--as`）。注：这比 models 保存路径**刻意更严**——保存路径允许对同连接同 model 的既有条目做字段 patch；实例化只负责「从无到有」新建 source，改既有条目不归它管。
4. 组装条目：`transport` 必写；`base_url` 有则写；凭据三形态——有 `api_key_env` 写 `api_key: ${ENV}`；本地无 key preset 写 `api_key: local`（占位字面值，note 中明示本地默认服务忽略它、且该占位不是密钥）；CLI preset 不写 api_key。magpie 不走这三种：它写 `connections`、四态 `auth`，参与者是 `transport: gateway` 且只带 `connection`。
5. 落盘复用 `editConfigText`（参与者，以及 magpie 的 `connections` / `auth`）+ `writeConfigAtomic`（源级拼接、校验、原子替换，与 models 保存同一通道）。
6. 输出：已创建 source `<id>`（preset 名）；提示下一步 `witan models` 发现模型。

### `witan presets` 列表

表格列：id / name / transport / endpoint / auth（`${ENV}` 或「订阅登录」或「本地」）/ note 摘要。`--json` 输出 preset 对象数组（字段同数据模型）。只读命令，不读配置、不联网。

### 与既有流程的衔接

- 实例化后 `witan doctor` / `witan models` 对该 source 的行为与手写 source 完全一致（验收 6）：发现走既有 lister，准入按 transport 的 toolPolicy，候选/激活规则不变。
- CLI preset（codex/claude-code）生成的 source 同样受零工具准入约束：可发现、可存候选、不可激活——与 spec 前文一致，`witan presets` 的 note 列明示。

## 验收标准

1. `witan presets` 列出上表的 preset（含后加的 `codex-responses` 与 `gemini-generate`），transport/endpoint/auth 与上表一致；`--json` 结构稳定（快照测试）。
2. 对每个 preset 实例化到临时配置：**编辑后的完整配置**通过 `validateConfig`；凭据按三形态断言——API preset 的 `api_key` 恒为 `${ENV}` 未展开文本、本地 preset 为占位字面值、CLI preset 无该字段；配置其余部分逐字节不变（拼接测试）。哨兵测试：把某 env 设为哨兵密钥值，实例化后再走一轮 models 保存，断言哨兵值不出现在文件任何位置（env 已设/未设两种情形）。
3. 重复实例化同一 id 报错且文件不变；`--as` 改名可成功；`--as` 不合 id 语法报错；未知 preset id 报错并列出可用 id。
4. 前置条件：配置文件不存在 → 报错指向 `witan init`；既有配置不合法（如 roles 悬空）→ 实例化失败、文件逐字节不变，且错误不被吞。
5. 本地 preset（ollama/lmstudio）落盘条目含占位 `api_key`。magpie 写连接与 `mode: none`，不写占位 key。doctor/models 对连不上的本地服务给出 error 状态，不崩溃。
6. preset 数据完整性单测：transport 合法、id 唯一且合语法、env 名格式、gemini-api 无 base_url、base_url 协议规则。
7. preset 生成的 source 与同连接手写 source 在 `discoverAll` 下结果一致（注入 lister 对比测试）；且准入链完整：CLI preset 生成的 source 发现→存候选成功、激活被拒且不落盘（交互/非交互一致）。
8. 模式互斥：`--preset` 与 `--models`/`--activate`/`--interactive`/孤儿 `--as` 同用报错；`--preset` 路径零 lister/生成调用（计数断言）；`witan presets` 不读配置不联网（离线可跑）。
