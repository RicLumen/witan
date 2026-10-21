---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-10-21
applies_to: release/v0.4
---

# Spec：Provider preset 目录

> 本 spec 对应 [ROADMAP](../../ROADMAP.md)「尚未实现的产品工作」第 2 项。前置：`witan models`（第 1 项）已实现——source（连接档案）从已有 participant 派生、发现/保存/激活三段分离。本 spec 只补「第一个 source 从哪来」：让用户不必手写 endpoint/key/model 即可新增连接。

## 目标

内置一份主流 provider 的连接模板目录（preset）：用户选一个 preset，一条命令即在配置里生成对应的 source participant 骨架（transport + endpoint + 凭据引用），随后走既有的 `witan models` 发现→多选→激活流程，不再手写 YAML 连接段。

## 核心概念

- **preset（连接模板）**：witan 内置的静态模板 = `{ id, name, transport, base_url?, api_key_env?, note? }`。preset 不是 participant，也不是注册表条目：实例化是**一次性拷贝**——生成的 participant 是普通条目，配置里不留 `preset` 出处字段，之后与手写条目完全同权、可任意改。
- **实例化（instantiate）**：把 preset 拷成一个新 participant（即新 source），id 默认取 preset id，可用 `--as` 改名。只写连接字段（transport / base_url / api_key 引用），**不写 model**（模型由发现决定）、**不写 roles**（激活是 models 的职责）、**不写 quota/free_tier**（账号维度调优，用户按自己账号情况补，preset 的 note 里给指引）。
- **凭据只写引用**：`api_key_env` 是环境变量名，落盘恒为未展开的 `${NAME}` 文本，沿用配置写入的防展开规则（源级拼接、校验后原子替换）。preset 本身不含任何密钥值，也不提供录入/存储密钥的 UX。

## 范围

- `src/models/presets.ts`：内置 preset 目录（数据 + 完整性校验 + 实例化）。
- `witan presets` 命令：列出内置 preset（表格 / `--json`）。
- `witan models --preset <id> [--as <name>]`：实例化一个 preset 为新 source participant 并落盘；落盘后打印下一步（运行 `witan models` 发现并选择模型）。
- 首批 preset（见下表）；每个 preset 的 endpoint/认证方式必须是公开可核实的事实。

## 非目标

- **网关预设**（magpie/cc-switch 式订阅中转、聚合端点）：ROADMAP 第 6 项，原生路径扎实后再做，本 spec 不含。
- 密钥录入、校验与存储 UX（如交互式粘贴 key、连通性试连）：实例化后用既有 `doctor`/`models` 发现验证即可，本 spec 不新做。
- 用户自定义 preset 文件（`~/.witan/presets.yaml` 之类）：v1 只内置；确有需求再立项。
- 发现/保存/激活语义的任何变更；preset 生成的 source 与手写 source 在后续流程中不可区分。

## 首批 preset

| id | name | transport | base_url | api_key_env | 备注 |
| --- | --- | --- | --- | --- | --- |
| `codex` | ChatGPT（Codex CLI 订阅） | codex-cli | — | — | 需本机已登录 Codex CLI；CLI transport 不满足零工具准入，只能作候选来源 |
| `claude-code` | Claude（Claude Code CLI 订阅） | claude-code | — | — | 同上，需本机已登录 Claude Code |
| `gemini-aistudio` | Google AI Studio（Gemini API） | gemini-api | —（官方端点，transport 不接受 base_url） | `GOOGLE_API_KEY` | 免费层约 5 RPM / 20 RPD（按项目计）；免费层用户自行补 `quota`/`quota_group`/`free_tier: true` |
| `openai` | OpenAI API | openai-compatible | `https://api.openai.com/v1` | `OPENAI_API_KEY` | — |
| `deepseek` | DeepSeek API | openai-compatible | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` | 思考档位目录暂未收录其模型，发现时显示 unknown（≠ 不支持） |
| `anthropic` | Anthropic API（兼容端点） | openai-compatible | `https://api.anthropic.com/v1` | `ANTHROPIC_API_KEY` | witan 无原生 anthropic-api transport（明确不支持），走其 OpenAI 兼容端点 |
| `ollama` | Ollama（本地） | openai-compatible | `http://localhost:11434/v1` | —（占位，见设计） | 本地服务忽略 key；当前 provider 要求非空 key，故落盘占位字面值 |
| `lmstudio` | LM Studio（本地） | openai-compatible | `http://localhost:1234/v1` | —（占位，同上） | 同上 |

## 设计

### 数据与完整性

`PRESETS: ProviderPreset[]` 静态数据。完整性由单测兜底（验收 5）：transport 必须是 loader 支持的集合；`gemini-api` 不得带 base_url（其 provider 构造即拒绝）；base_url 为 https，例外仅 localhost/127.0.0.1 的 http；`api_key_env` 匹配 `/^[A-Z][A-Z0-9_]*$/`；id 唯一且为合法 participant id 字符集。

### 实例化

```
witan models --preset gemini-aistudio [--as gemini-2]
```

1. 查 preset；不存在 → 报错并列出可用 id。
2. 定 participant id：`--as` 优先，否则 preset id。id 已存在于配置 → 报错（不覆盖、不 patch；改名用 `--as`）。此规则与 models 保存路径的防覆盖守卫一致。
3. 组装条目：`transport` 必写；`base_url` 有则写；凭据：有 `api_key_env` 写 `api_key: ${ENV}`；本地无 key preset 写 `api_key: local`（占位字面值，note 中明示本地服务忽略它、且该占位不是密钥）。
4. 落盘复用 `editConfigText({ newParticipants })` + `writeConfigAtomic`（源级拼接、校验、原子替换，与 models 保存同一通道）。
5. 输出：已创建 source `<id>`（preset 名）；提示下一步 `witan models` 发现模型。与 `--models`/`--activate` 同用时互斥（报错），避免一次命令跨两段流程。

### `witan presets` 列表

表格列：id / name / transport / endpoint / auth（`${ENV}` 或「订阅登录」或「本地」）/ note 摘要。`--json` 输出 preset 对象数组（字段同数据模型）。只读命令，不读配置、不联网。

### 与既有流程的衔接

- 实例化后 `witan doctor` / `witan models` 对该 source 的行为与手写 source 完全一致（验收 6）：发现走既有 lister，准入按 transport 的 toolPolicy，候选/激活规则不变。
- CLI preset（codex/claude-code）生成的 source 同样受零工具准入约束：可发现、可存候选、不可激活——与 spec 前文一致，`witan presets` 的 note 列明示。

## 验收标准

1. `witan presets` 列出首批 8 个 preset，transport/endpoint/auth 与上表一致；`--json` 结构稳定（快照测试）。
2. 对每个 preset 实例化到临时配置：生成的 participant 通过 `validateConfig`；`api_key`（如有）恒为 `${ENV}` 未展开文本；配置其余部分逐字节不变（拼接测试）。
3. 重复实例化同一 id 报错且文件不变；`--as` 改名可成功；未知 preset id 报错并列出可用 id。
4. 本地 preset（ollama/lmstudio）落盘条目含占位 `api_key` 且 doctor/models 对其发现失败是优雅的 error 状态（连不上本地服务时），不崩溃。
5. preset 数据完整性单测：transport 合法、id 唯一、env 名格式、gemini-api 无 base_url、base_url 协议规则。
6. preset 生成的 source 与同连接手写 source 在 `discoverAll` 下结果一致（注入 lister 对比测试）。
7. `--preset` 与 `--models`/`--activate` 同用报错；`witan presets` 不读配置不联网（离线可跑）。
