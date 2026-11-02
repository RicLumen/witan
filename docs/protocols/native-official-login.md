---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-11-02
applies_to: dev
---

# Spec：原生官方登录（Codex Responses 与 Gemini generateContent）

> 本文是草案，不是实现，也不是锁定。它记录 2026-11-02 的 owner 决定：
> 用户要能在 witan 里直接配置 Codex 与 Antigravity/Gemini，走各自的
> 原生官方登录，不把 magpie 当成必经网关。magpie 继续作为一条可选的
> gateway 路线存在。
>
> 复核基线：`dev` `e3f24d8`。下面「现状」里的三条，是同一次真实试点
> 的观察，并已对这个提交的源码核对。证据是仓库里的路径，不是一台
> 开着的上游，也不是 magpie 的配置文件。本文不读 magpie 的
> `providers.json`、`logins.json`、`caller-keys.json`、`settings.json`。
>
> 厂商行为只写官方文档里有的句子。文档没写的格子标「未知」，
> 不得写成已经支持。状态保持 draft。
> 统一 API 的锁定表仍以
> [unified-api-access](unified-api-access.md#uaa-lock-criteria) 为准；
> 本文只说明将来实现会碰到哪些行。

## 目标

- Codex（ChatGPT 订阅登录，以及 OpenAI API key）和 Gemini 官方
  `generateContent` 都能写成 witan 的一条连接：端点、wire、认证引用、
  `quota_pool`、`capability`、`visibility`。一次合议里可以和 magpie
  上的参与者混用。引擎不因为参与者来自哪条路而改变 v1/v2 的阶段。
- 审议者仍然只聊天。请求里不放工具定义，witan 不执行模型返回的工具
  调用。共享 Host 沙箱保持现状。
- 截断的输出不能当成该参与者的回答。失败分得清「本地没连上」和
  「上游返回了错误」。
- `codex-cli` 的受限读门槛保持 fail-closed。原生路线用无工具的 HTTP
  传输通过准入，不给 `codex-cli` 补一张借来的证据。

## 范围

- 两条新的 route profile：`openai-responses-v1`、`gemini-generate-content-v1`。
- 它们的请求/响应与 witan 一轮 chat 的对应、回执用量、截断、错误、
  是否流式。
- 原生登录的凭据放在哪、谁可以刷新，以及和现有 Codex 刷新冲突的关系。
- 准入：`codex-cli` 继续没有受限读证据；新的 API 参与者按无工具构造通过。
- 连接字段与 `witan models --preset` 要写什么。
- 和 UAA 锁定表的关系，以及单元测试加一次便宜的真实试点该断言什么。

## 非目标

- 不改 v1（`src/deliberation`）或 v2（`src/consensus`）的阶段、投票、
  判定、整场阻断。不做 v3。
- 不改共享 Host 沙箱，不给这两条路线加服务器端工具，也不让审议者执行。
- 不取消 magpie。`witan models --preset magpie` 仍写
  `openai-chat-v1` 的 chat 连接（见
  [unified-api-access](unified-api-access.md) §7）。本文不读 magpie 配置。
- 不把现有 `codex-responses-v1`（转到 `/backend-api/codex/responses`）
  或 `agy-internal-v1`（`/v1internal:*`）当成官方 wire。前者是当前
  路由表里的一条非 chat 档案；后者在源码里写明是按流量形状的临时表。
- 不实现 Anthropic 生成。不改 `gemini-api` 这个已有的 AI Studio key
  传输（它继续拒绝自定义 `base_url`）。
- 不把 `pool_state: verified` 写进配置。证据绑定仍未落地（UAA-L08）。
- 不在本文宣称订阅剩余额度已知，也不宣称服务端没有工具。
- 不做 TUI。不跑本文「测试计划」里的真实试点；试点仍受 UAA-L16
  的规模门槛约束。

## 现状（`dev` `e3f24d8`）

这三条是试点现象。源码对得上，所以不是配置笔误。

1. **`codex-cli` 进不了审议。** `CodexCliProvider.toolPolicy` 是
   `sandboxed`，类上没有 `restrictedReadBinding`
   （`src/providers/cli/codex.ts`）。`isAdmissibleProvider` 对非
   `disabled` 且没有 binding 的 provider 直接失败，原因是
   `evidence`，注释写明 `codex-cli` 没有受限读模式，别人的证据也不能
   借用（`src/admission/evidence.ts`）。v1 的 `resolveParticipants`
   在 `requireRestrictedRead` 下把这个裁决写成参与者状态
   （`src/providers/factory.ts`），`deliberate` 再打印
   `participant <id> unavailable (evidence), excluded`
   （`src/deliberation/protocol.ts`）。试点里的 id 是 `luna`，
   所以日志是 `luna unavailable (evidence), excluded`。
   加载器对 `codex-cli` 加上 `restricted_read` 会直接拒绝
   （`src/config/loader.ts`）。v2 不走这条「排除后继续」：二进制若能
   `--version`，整场会因同一证据裁决而 blocked
   （`src/consensus/protocol.ts` 的 evidence admission）。两条协议都是
   fail-closed，本文不放宽它们。
2. **没有 agy / Antigravity 传输。** `createProvider` 的传输分支是
   `codex-cli`、`claude-code`、`gemini-api`、`openai-compatible`、
   `mock`、`gateway`；`gemini-cli` 与 `anthropic-api` 显式抛错
   （`src/providers/factory.ts`）。没有任何 `agy` 分支。
   `gemini-api` 是 AI Studio key 加官方 SDK，拒绝 `base_url`
   （`src/providers/api/gemini.ts`）。它不是 Antigravity 登录。
3. **gateway 参与者只接受 chat。** `wire_protocol !== 'chat'` 时
   工厂抛错，不改路由
   （`src/providers/factory.ts`；测试名「factory rejects non-chat wire
   protocols instead of misrouting them」，
   `src/providers/api/gateway.test.ts`）。`GatewayApiProvider` 只向
   chat 路由 POST `model` / `messages` / 可选 `reasoning_effort`
   （`src/providers/api/gateway.ts`）。内置 `codex-responses-v1` 的
   wire 是 `responses`，入站 `POST /v1/responses`，上游改写到
   `POST /backend-api/codex/responses`（`src/gateway/profiles.ts`）。
   这条连不上 chat 工厂。加载器还拒绝「非 chat wire 却把
   `capability.generation` 写成 `chat`」（`src/config/loader.ts`，
   UAA-L19）。`agy-internal-v1` 的 wire 是 `gemini`，同样到不了生成。
   Gemini 的原生 `generateContent` 没有生成实现。

OpenAI 写明：套餐推理要用 `POST https://api.openai.com/v1/responses`，
不要指向 ChatGPT 的 `backend-api`
（[Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)）。
因此现有 `codex-responses-v1` 不能改个名字就当成官方路线。

## 设计

连接对象仍是 UAA-L18 的那一组字段，不另起一个 `wire` 字段。
`wire_protocol` 继续用短名（`responses`、`gemini`），route profile
的 id 才是下面的 wire 格式名。`auth_ref` 仍是四态声明，秘密不进连接。
`quota_pool.pool_state` 仍只有 `declared` 与 `unknown`。
`capability.tools` 仍是 `none`。`visibility` 在这两条官方直连上是
`direct`。回执 `source` 由传输判定（UAA-L06），不能靠配置 `receipt_source`
改写。

`gateway` 传输今天把回执 `source` 写死为 `gateway`。官方直连若复用这个
类，回执会把直连说成网关。实现时用单独的传输 id，让「`gateway` 恒为
`gateway`」这句继续成立：

| 传输 id | route profile | `wire_protocol` | `capability.generation` | 回执 `source` | `visibility` |
| --- | --- | --- | --- | --- | --- |
| `openai-responses` | `openai-responses-v1` | `responses` | `responses` | `direct` | `direct` |
| `gemini-generate` | `gemini-generate-content-v1` | `gemini` | `gemini` | `direct` | `direct` |
| `gateway`（不变） | `openai-chat-v1` | `chat` | `chat` | `gateway` | `gateway` |

加载器今天只接受 `generation: chat | none`。实现时才放行上面两个新值，
并且要求 generation 与 wire、profile 三者一致；不一致就拒绝加载。
在那之前，UAA-L19 仍是当前代码的范围锁。本文不把该行改成已实现。

magpie 连接保持 chat。新传输读的是自己的连接，不把非 chat 请求塞进
`GatewayApiProvider`。

### 1. `openai-responses-v1`

官方端点，两类凭据共用这一条 profile：

- ChatGPT 套餐，经 Sign in with ChatGPT 的 access token：
  `POST https://api.openai.com/v1/responses`，`Authorization: Bearer`。
  每次推理 `store: false` 且 `stream: true`。不要指向 `backend-api`。
  成功只认 `response.completed`。`response.incomplete`、显式错误、
  中断的流都不是成功。额度错误可以在流已经开始之后以
  `response.failed` 到达，code 为
  `subscription_sharing_usage_limit_exceeded` 或
  `subscription_sharing_usage_unavailable`
  （同上 [Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)）。
- OpenAI API key：同一 URL、同一 Bearer 头。公开的创建示例可以不流式，
  响应体就是一个 Response 对象
  （[Responses create](https://developers.openai.com/api/reference/resources/responses/methods/create)）。
  `store` 省略或为 true 时，应用状态默认保留至少 30 天；`store: false`
  才要求不按该默认保留
  （[Data controls](https://developers.openai.com/api/docs/guides/your-data)）。
  API key 不继承套餐那两条强制字段。

连接的 `endpoint` 只写 origin `https://api.openai.com`。profile 的
入站与上游都是 `POST /v1/responses`，不做路径改写，不附加
`chatgpt-account-id`。该头出现在现有 `codex-responses-v1` 里；
上面引用的套餐文档只写了 Bearer，没有这个头。本文不把它加到新 profile。

**套餐请求还要遵守的限制**（[Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)）：

- `input` 是数组，带上这一轮需要的上下文。不要在 HTTP 里带
  `previous_response_id`。
- 系统说明用顶层 `instructions`，或 developer 消息。显式的
  `{type: "message", role: "system"}` 会被拒绝。
- 不要发送文档列出的不支持字段：`background`、`conversation`、
  `max_output_tokens`、`max_tool_calls`、`metadata`、`moderation`、
  `multi_agent`、`prompt`、`prompt_cache_retention`、`safety_identifier`、
  `temperature`、`top_logprobs`、`top_p`、`truncation`、`user`。
- 不发送 `tools`。文档把图像生成、file search、Code Interpreter、
  计算机使用、托管 MCP 等列为不支持；函数工具即便官方允许，
  审议者也不使用。模型若仍返回工具调用，见下面的失败规则。

API key 模式同样不发送 `tools`，同样把系统说明放在 `instructions`，
同样设置 `store: false`（这是 witan 的请求选择，用来避开默认的 30 天
应用状态保留；它不是套餐条款对 API key 的要求）。API key 模式不设置
`stream: true`，读一份完整 JSON。

**一轮 chat 怎么映射**

witan 的一轮是 `messages[]`（`user` / `assistant` 的文本）加可选的
`systemPrompt`。

- `systemPrompt` → 顶层 `instructions` 字符串。两种模式都这样写，
  避免套餐拒绝 system 角色。
- 已有的 user 文本 → `input` 里的 user 消息。
- 已有的 assistant 文本 → `input` 里的 assistant 输出消息
  （参考里的 `ResponseOutputMessage`，内容为 `output_text`）。
  只回放 witan 已经接受的完整回答，不回放被截断的文本，不回放工具调用。
- 参与者的生效 `reasoning_effort` 若有值，写成 `reasoning.effort`。
  不写 chat 的 `reasoning_effort` 字段。套餐的「不要发送」清单里没有
  `reasoning`。某个模型拒不接受该值时，沿用现有档位规格：不悄悄拿掉
  再重试。
- `model` 用参与者配置的模型名。套餐账号实际有哪些 slug，以
  `GET https://api.openai.com/v1/models` 里 `visibility: "list"` 的
  `slug` 为准（Models and inference）。本文不新编模型名。

**流式**

- 套餐：必须流式。witan 仍只在终端事件之后把一整段文本交给审议。
  增量事件不是回答。
- 回答文本只取 `response.completed` 所带 Response 上的 `output_text`。
  非流式 API key 则只在顶层 `status === "completed"` 时取同一处文本。
  完成对象里没有这段文本，就失败，不用增量拼出来的半段补上。
- 流在 `response.completed` 之前结束：失败，丢弃已经看到的增量。

**回执用量**

Response 的 `usage` 字段（Responses create 参考）：

| 上游字段 | 回执 |
| --- | --- |
| `usage.input_tokens` | `usage.input` |
| `usage.output_tokens` | `usage.output` |
| `usage.input_tokens_details.cached_tokens` | `usage.cached` |
| `usage.output_tokens_details.reasoning_tokens` | `usage.reasoning` |
| `id` | `responseId` |
| `model`（非空字符串） | `reportedModel` |

缺的分项保持未知，不填 0。没有 `usage` 对象时 `basis` 为 `unknown`，
有则为 `reported`。`reportedModel` 缺省保持 null，展示层才说「回执未报」。
`source` 为 `direct`。不把请求名写回 `reportedModel`。

**截断，fail-closed**

Response 的 `status` 是 `completed`、`failed`、`in_progress`、
`cancelled`、`queued`、`incomplete` 之一。只有 `completed` 且拿到
`output_text` 才是回答。

- `incomplete`：不返回 `output` 里的文本。`incomplete_details.reason`
  为 `max_output_tokens` 时记 token 上限；为 `content_filter` 时记内容
  过滤。`max_messages` 与 `steered` 同样不是完整回答，调用失败。
  已有的 `IncompleteGenerationError` 继续承担「不把截断正文当答案」
  （`src/providers/api/stop-reason.ts`）；这两个官方原因若对不上现有的
  两种 kind，实现要显式失败，不能为了塞进 kind 而把文本交出去。
- `failed`：上游错误。有 `error.code` 就记 code，不记可能含秘密的
  `error.message` 原文。套餐的两个 `subscription_sharing_*` code
  是额度，不是本地网络故障。
- `in_progress`、`queued`、`cancelled`：不是完整回答。
- 输出里只有工具调用、没有 `output_text`：失败，不执行工具。

**错误**

| 情况 | 归类 |
| --- | --- |
| DNS、连接被拒绝、TLS 在 HTTP 状态之前失败、超时且没有 HTTP 状态 | 本地不可达。不是上游错误 |
| HTTP 401 | `UPSTREAM_AUTH_REJECTED`（与 `GatewayUpstreamError` 的 401 相同） |
| 其它 HTTP ≥ 400 | `UPSTREAM_ERROR` |
| 上面的 `incomplete` / 非 completed | 截断或不完整，见上 |

今天的转发器把套接字失败也收成 `GatewayError` code `upstream_error`
（`src/gateway/forwarder.ts`）。新传输不能沿用这个名字来表示「没连上」。
错误正文用固定短句，不回显上游 body（UAA-L12 的同一条边界）。

401 的再试只允许发生在「这份凭据的刷新器就是 witan，且该会话没有
第二个刷新者」时，最多一次。读只读 token 或委托 CLI 刷新时禁止
自动再刷。见 §3。

### 2. `gemini-generate-content-v1`

官方已写明、本文愿意当作 wire 的，是 Gemini API 的
`models.generateContent`，不是 Antigravity 进程内部的路径。

- 方法与 URL：`POST https://generativelanguage.googleapis.com/v1beta/{model=models/*}:generateContent`
  （[Generating content](https://ai.google.dev/api/generate-content)）。
- 连接 `endpoint` 只写 origin
  `https://generativelanguage.googleapis.com`。
- 模型名放在路径里。profile 用一条模板，不用通配符：
  `POST /v1beta/models/{model}:generateContent`。`{model}` 只替换参与者
  的模型 id。id 含 `/`、`\`、`..` 或 `:` 则拒绝发送。官方格式是
  `models/{model}`，前缀由 profile 加上，不让模型字符串自己写路径。
- 同页还有 `models.streamGenerateContent`。审议要的是带最终
  `finishReason` 的完整正文，本文用非流式的 `generateContent`。
  非流式 REST 一轮最多 32,768 个输出 token；到顶且还有额度时，官方会给
  `finishReason: CONTINUATION` 和一个 `continuationToken`
  （[Long decode](https://ai.google.dev/gemini-api/docs/generate-content/long-decode)）。
  本文不自动续写。见到 `CONTINUATION` 就失败，不返回这一跳的文本，
  也不把 token 再送回去。

Antigravity 官方文档写了另一件事：个人 Google 账号（Free / Pro / Ultra）
在 Antigravity 自己的界面里做浏览器登录；CLI 用系统钥匙串；
`auth.type: oauth-personal` 表示这类订阅
（[Authenticate](https://antigravity.google/docs/install/)）。
同一页写明，改用 Gemini API key 时请求直接去 Gemini API，并且不建立
账号会话。企业路线点名的主机是 `aiplatform.googleapis.com`。
这些页面没有给出「第三方拿着 Antigravity 个人登录，去调用哪一个
HTTP 路径」的契约。那条路径在本文是未知。`agy-internal-v1` 继续只是
临时路由表，不拿来生成，也不要在实现里接到这个 preset。

**认证（只限文档写了的）**

- API key：生成示例把 key 放在查询参数 `key` 里
  （同上 Generating content 的 curl）。凭据是 witan 自己的 api-key
  记录，经 `auth_ref` 引用。不读 `~/.gemini/antigravity-cli/settings.json`，
  不读钥匙串。
- OAuth：Gemini API 的 OAuth 快速入门面向测试环境，scope 写的是
  `https://www.googleapis.com/auth/cloud-platform` 与
  `https://www.googleapis.com/auth/generative-language.retriever`，
  curl 示例用 `Authorization: Bearer` 加 `x-goog-user-project`
  （[OAuth quickstart](https://ai.google.dev/gemini-api/docs/oauth)）。
  这是用户自己的 OAuth 客户端，打到 Generative Language API。
  它是不是 Antigravity 的 Free / Pro / Ultra 额度，文档没写，标未知。
  快速入门自己也说生产环境要另选合适的凭据。

**一轮 chat 怎么映射**

- `systemPrompt` → `system_instruction.parts[].text`（同页的 system
  instruction 示例）。
- user 消息 → `contents[]`，`role: "user"`，`parts[].text`。
- assistant 消息 → `role: "model"`。只放已经接受的完整回答文本。
- 不发送 `tools` / `tool_config`。不设置 `includeThoughts`。
  思考摘要的官方开关是 `includeThoughts: true`，摘要部分带
  `thought: true`（[Gemini thinking](https://ai.google.dev/gemini-api/docs/generate-content/thinking)）。
  即便响应里出现 `thought: true` 的 part，也不把它算进回答。
- 生效的 `reasoning_effort` 若有值，沿用现有 `gemini-api` 已发送的
  `generationConfig.thinkingConfig.thinkingLevel`（原生值透传，
  见 [reasoning-effort-runtime](reasoning-effort-runtime.md)）。
  不另造一套档位名。
- REST 多轮是否必须回放 thought signature：思考文档说，走 REST 且
  改写历史时要自己处理 signature，并说明带函数声明的思考请求会返回
  signature。本文不发送函数声明。无工具纯文本多轮要不要回放
  signature，标未知。上游若因缺少 signature 拒绝，调用失败，
  不删掉历史再重试。

**回执用量**

`usageMetadata`（Generating content 的 UsageMetadata）：

| 上游字段 | 回执 |
| --- | --- |
| `promptTokenCount` | `usage.input` |
| `candidatesTokenCount` | `usage.output` |
| `cachedContentTokenCount` | `usage.cached` |
| `thoughtsTokenCount` | `usage.reasoning` |

缺项不填 0。有 `usageMetadata` 时 `basis` 为 `reported`，否则 `unknown`。
现有 `gemini-api` 把 `reportedModel` 留空，因为 SDK 响应没有模型字段
（`src/providers/api/gemini.ts`）。REST 若给出非空的模型版本字符串，
实现可以把它写入 `reportedModel`；字段名以当时的官方响应为准。
本文不指定一个未经本页字段表核对的名字。没有该字符串就保持 null。
`source` 为 `direct`。

**截断，fail-closed**

沿用 `assertCompleteGeneration` 已经认识的原因，并补上官方有、
现有集合没有的「这一跳没完」：

- `MAX_TOKENS`：token 上限。思考文档写明此时输出可能是截断的或空的，
  思考 token 仍会计费。不返回已有文本。
- `SAFETY`、`RECITATION`、`LANGUAGE`、`BLOCKLIST`、`PROHIBITED_CONTENT`、
  `SPII`：内容过滤。无候选但有 `promptFeedback.blockReason` 时同样失败
  （现有 `gemini-api` 已这样）。
- `CONTINUATION`：不完整。失败，不续写，不用这一跳的文本。
- `STOP`：自然停止，才可以取非 thought 的文本。空文本仍然失败
  （与现有「Gemini returned empty response」相同）。
- `finishReason` 缺失：不推断为截断（`stop-reason.ts` 的现规则）。
- `OTHER`（官方：未知原因）与 `IMAGE_SAFETY`：现有过滤集合已含
  `image_safety`。`OTHER` 今天不会触发 `IncompleteGenerationError`。
  本文不把它改成失败或成功；见文末待决。

**流式**

这一 wire 的生成不流式。可用性检查若需要列模型，用官方的列模型请求，
不发起 `generateContent`（与现有 `gemini-api` 的预检同一原则：预检不花
生成额度）。

**错误**

与 §1 同一张表：没有 HTTP 状态是本地不可达；401/403 且官方把它们当作
凭据被拒绝时记 `UPSTREAM_AUTH_REJECTED`（生成前的列模型在 `gemini-api`
里把 400 与 403 当成 `no_auth`，生成中的 401/403 才是这一次调用的
上游拒绝）；其它 ≥ 400 为 `UPSTREAM_ERROR`。正文不回显。

### 3. 认证

witan 今天的「登录」是：用户把一份已经拿到的凭据交给 `witan auth`，
校验后写入 `~/.witan/auth`（可用 `WITAN_AUTH_DIR`），配置里只留引用。
没有浏览器登录，也没有 device-flow（`src/auth/commands.ts`）。
Codex 导入读的是 auth 文件里的 `tokens.access_token` /
`refresh_token` / `id_token` / `account_id`，然后交给
`CodexRefresher`。刷新器向 `https://auth.openai.com/oauth/token`
POST Codex CLI 的公开 client id（`src/auth/refreshers/codex.ts`）。
每次导入都打印共享会话警告：两个写入者刷新同一 OAuth 会话会烧掉
对方正在轮换的 refresh token；来源路径落在 `~/.codex` 或 `~/.gemini`
下面时，警告会点明这像一份还在使用的 CLI 登录
（`sharedSessionNote`，同文件）。

官方侧：

- Codex 把登录缓存在 `~/.codex/auth.json`，或操作系统的凭据库。
  ChatGPT 登录会在使用中自动刷新
  （[Authentication](https://learn.chatgpt.com/docs/auth)）。
  `cli_auth_credentials_store` 为 `file` 时，文件在 `CODEX_HOME`
  （默认 `~/.codex`）的 `auth.json`。
- 官方的 CI 说明：支持的做法是让 Codex 自己刷新并留下更新后的
  `auth.json`，不是由旁的程序去调刷新接口。另一台机器或并行任务先
  轮换过 token 之后，旧文件会失效
  （[Maintain Codex account auth in CI/CD](https://learn.chatgpt.com/docs/auth/ci-cd-auth)）。
- Sign in with ChatGPT 条款要求：用本应用自己的名字登录；token 只通过
  OpenAI 支持的登录流程获取；持久保存必须在用户控制的本地，不在远端
  托管环境；套餐只服务用户连接的那一个应用，不得做成给其它工具用的
  通用 API；不得把一个用户的订阅用来完成另一个用户的请求
  （[Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/)，2026-09-29）。

因此「witan 导入 `~/.codex/auth.json` 再自己刷新」就是警告里的第二个
写入者，也不是条款所写的「用户连接的那个应用」。UAA §8.2 已把这条
现有路径标成官方登录不满足。本文不把该路径提升为推荐。

三条避免冲突的做法，实现时只能选一种作为订阅登录，不能叠用：

| 做法 | witan 碰不碰 refresh token | 和官方文字的关系 |
| --- | --- | --- |
| 只读 access token | 读 token，从不调用刷新。过期就失败并要求重新登录。CLI 仍是唯一刷新者 | 避开了双写。token 仍来自 Codex 这个已连接的应用，不是 witan 自己的登录。条款里的「只服务所连接的应用」是否因此满足：未知，本文不写成满足 |
| 委托 CLI 刷新 | witan 不调用 token 端点。需要新 token 时只通过 Codex CLI 自己的刷新去更新它持有的文件，然后再读 access token | 与 CI 文档「让 Codex 刷新」同向。有没有一条只刷新、不发起模型调用的官方子命令：未知。若所谓委托其实是再跑一轮带工具的 `codex exec`，则不符合「审议者只聊天」 |
| witan 自己的登录 | 单独的 Sign in with ChatGPT 客户端，会话只由 witan 刷新，Codex CLI 继续用自己的会话 | 与条款里的应用身份、支持的登录流程同向。witan 是否已经注册该客户端：未知。授权 URL 与 token URL 以当时的 SIWC 文档为准，本文不抄一个未核对的地址，也不复用 Codex CLI 的 client id |

本文建议实现时采用第三种，外加 API key 模式（API key 没有 refresh
轮换）。前两种留在待决里，不作为默认。无论选哪种，都禁止：

- 复制 `~/.codex/auth.json` 进 witan 存储后再由 `CodexRefresher` 刷新。
- 两个进程同时刷新同一 refresh token。
- 读取 magpie 的登录文件来「顺便」拿到 Codex token。

API key 走现有 `witan auth add-api-key`：秘密从 stdin 进 witan 存储，
连接用 `mode: credential`、`scheme: bearer`、`credential_ref`。
预设不写占位 key。

Gemini 侧没有与 Codex 同等的官方「refresh token 一次一换」句子，
轮换与否标未知。避免冲突的规则仍然适用：witan 不导入 Antigravity
钥匙串里的 token，也不刷新它。API key 与上面的自有 OAuth 客户端是
witan 持有的凭据。Antigravity 文档里的 `GEMINI_API_KEY` 是 CLI 的
环境变量；witan 的凭据引用可以指向用户为自己的 Gemini API key
设置的变量名，但不去读 Antigravity 的 settings 文件。

`~/.witan/auth` 在用户自己的机器上，符合条款里「本地、用户控制」
这一句的字面方向。把同一存储放到远端托管环境是否还符合该句，
条款写的是不符合「远端或托管环境」。本文的试点只考虑用户本机。

### 4. 准入

原生参与者是 HTTP，请求不含工具，`toolPolicy` 为 `disabled`。
`isAdmissibleProvider` 对 `disabled` 按构造通过，不要求受限读证据。
这和 `gemini-api`、`openai-compatible`、`gateway` 相同。

这不改变 `codex-cli`：

- 仍无 binding，仍不能凭任何证据准入。
- `restricted_read` 在加载期仍拒绝。
- 不把新传输的「按构造通过」记到 `codex-cli` 头上，也不把
  `toolPolicy` 改成 `disabled`。
- v1 仍打印 `unavailable (evidence), excluded`；v2 仍整场 blocked。

agy / Gemini 参与者需要的证据就是这条无工具构造，加上连接可准入
（四态 auth 已配置或显式 `none`，profile 与 wire 一致，凭据真能读到）。
不需要、也不接受受限读三件套。显式 `mode: none` 只适合没有凭据的
本地服务；这两条官方 origin 不是这种服务，预设不写 `none`。
auth 缺失时只让该参与者 `no_auth`，不打上游（UAA-L02 的同一行为）。

服务端工具仍是未知。不发送工具定义只能约束 witan 不执行客户端工具，
不能证明厂商侧没有工具（统一 API spec §4）。两条新路线和现有 API
通道使用同一个信任假设，不更强，也不更弱。

模型若返回函数调用而没有文本回答：该次调用失败，host 不执行。
审议协议看不到一个「半截工具调用」。

### 5. 配置与预设

参与者引用 `connection`，并写 `model`。不在参与者上再写一份
`base_url` / `api_key`。`quota_pool` 在连接上，rpm/rpd 仍在参与者上
（UAA-L18）。订阅剩余未知就保持未知，不写 `verified`，也不把
`remaining` 当成调用开关（UAA-L09）。

预设用现有的 `witan models --preset`，不读外部配置文件：

| preset id | 传输 | 连接 | 不动的旧 preset |
| --- | --- | --- | --- |
| `codex-responses` | `openai-responses` | origin `https://api.openai.com`，wire `responses`，profile `openai-responses-v1`，`quota_pool.pool_state: unknown`，`capability` `{ generation: responses, tools: none }`，`visibility: direct`，auth `mode: unknown` | `codex` 仍是 `codex-cli`，仍只是候选来源 |
| `gemini-generate` | `gemini-generate` | origin `https://generativelanguage.googleapis.com`，wire `gemini`，profile `gemini-generate-content-v1`，池与 tools 同上，`generation: gemini`，`visibility: direct`，auth `mode: unknown` | `gemini-aistudio` 仍是 `gemini-api` 加 `${GOOGLE_API_KEY}` |

`mode: unknown` 不可准入，直到用户用 `witan auth` 写入自己的凭据
并把声明改成 `mode: credential`。预设不写模型名、不写 roles、
不写 `api_key: local`、不写 `receipt_source`。发现模型时：
Codex 套餐用上面的 `GET /v1/models`；Gemini API key 用官方列模型。
发现不是生成，也不把列模型路径加进 host 的 CLI 代理白名单。

`codex` 与 `gemini-aistudio` 的 id 不改，避免一条旧命令换了传输。
若 owner 希望就用这两个旧 id，见待决。

### 6. 和 UAA 锁定表的关系

当前代码在这些行上的结论不变。下表是「按本文实现之后，哪一行的
字面还成立」。实现 PR 必须改测试或改锁定行里的句子，不能让旧测试
在新行为下偶然变红却把断言改弱。

| 行 | 本文之后 |
| --- | --- |
| UAA-L01 | `gateway` 仍只发 chat。`openai-responses` 与 `gemini-generate` 不是 gateway，不能拿 L01 去拒绝它们，也不能让 gateway 开始发 Responses。非 chat 的 `codex-responses-v1`、`agy-internal-v1`、`anthropic-messages-v1` 仍然不能生成 |
| UAA-L02 | 仍适用。新传输的坏认证只降级该参与者 |
| UAA-L03 | 仍适用。profile 未知或 wire 与 profile 不符，不可准入 |
| UAA-L04、L05 | 仍适用。新回执使用同一套 `reportedModel` / 用量缺失规则 |
| UAA-L06 | 保持「`gateway` 恒为 `gateway`」。新传输的 `source` 固定 `direct`，配置改不了。若实现改成一个传输身兼两职，必须先改这一行的句子 |
| UAA-L07、L08、L09 | 不放宽。新连接的池状态仍不能是 `verified` |
| UAA-L10、L11 | magpie 预设不动，仍不读 magpie 配置 |
| UAA-L12 | 新传输的错误正文同样是固定短句 |
| UAA-L13 | 只覆盖 witan 独占的会话。共享 CLI 会话不允许走这个刷新器 |
| UAA-L14、L15 | 新回执要出现在 v1 与 v2 的 CLI 和 MCP 里，字段与账本一致 |
| UAA-L16 | 仍未满足。将来的真实试点走本文的两条路线，加上一条已经存在的 deepseek chat，见测试计划。mock 不能代替这一行 |
| UAA-L17 | 本文不把 §8.2 的任何格子改成「满足」。官方端点被真实调用且记录之后，才能重写「接口支持方式」的证据。凭据格子在 witan 还没有自己的 SIWC 客户端之前保持不满足 |
| UAA-L18 | 字段集合不变。`capability.generation` 增加 `responses` 与 `gemini` 两个值。现在拒绝非 chat generation 的测试要在实现时改成「只拒绝未列入的 generation」，而不是删掉拒绝 |
| UAA-L19 | 2026-10-31 的「生产生成仅 chat」仍描述当前代码。2026-11-02 的 owner 决定把 Responses 与文档中的 Gemini `generateContent` 放进后续实现范围；Anthropic 仍在范围外。实现合并之前不要把本行改成已完成，也不要把它写成「四条都已可用」 |
| UAA-L20 | 两篇 spec 都保持 draft |

## 测试计划

本文不附带这些测试。实现 PR 才添加。

**单元（无网络，无真实密钥）**

- 加载：`generation: responses` 只接受 `openai-responses-v1`；
  `generation: gemini` 只接受 `gemini-generate-content-v1`；
  交叉组合拒绝。`pool_state: verified` 仍拒绝。
- 工厂：`gateway` 加 `openai-responses-v1` 仍抛错（L01 不退化）。
  新传输在 auth 不可用时是 `no_auth`，不抛出整场。
- 映射：系统说明进 `instructions` 或 `system_instruction`；
  请求体没有 `tools`；套餐体含 `store: false` 与 `stream: true`；
  API key 体含 `store: false` 且不流式；路径不是
  `/backend-api/codex/responses`，也不是 `/v1internal:generateContent`。
- 回执：用量分项对上表；缺项不是 0；`reportedModel` 缺省为 null；
  `source` 为 `direct`。
- 截断：`incomplete`、`MAX_TOKENS`、`CONTINUATION`、内容过滤、
  流提前结束，都不返回部分文本。断言错误对象上没有那段文本。
- 错误：连接拒绝不使用 `UPSTREAM_ERROR`；HTTP 500 才是上游；
  401 是 `UPSTREAM_AUTH_REJECTED`；消息里没有响应 body。
- 刷新：指向 `~/.codex` 的导入不会在同一次调用里再 POST token 端点。
  独占会话的 401 再试最多一次。只读模式的 401 不再试。
- 准入：`codex-cli` 仍是 `evidence` 失败；新传输 `toolPolicy === 'disabled'`
  且没有 binding 也能通过。v1 排除、v2 阻断的现有用例保持。
- 预设：`codex-responses` 与 `gemini-generate` 写出上表；不写密钥；
  旧 `codex`、`gemini-aistudio`、`magpie`、`deepseek` 的断言不变。
- 类型：新测试文件能过 `tsc -p tsconfig.tests.json --noEmit`。

**便宜的真实试点（UAA-L16，实现之后、owner 写下规模才跑）**

一次 v1 合议，三个参与者，各少量轮次。额度上限、轮数、是否点名
astra，仍要 owner 事先写在 UAA-L16 上。本文只定路线，不定规模。

| 参与者 | 路线 | 断言 |
| --- | --- | --- |
| `luna` | 新的 Codex Responses 连接，模型 slug 用该账号 `GET /v1/models` 列出来的一个，不在 spec 里写死 | 不再出现 `unavailable (evidence)`。回执 `source` 为 `direct`。若响应不完整，该参与者失败且记录里没有半段正文 |
| owner 称为 `gemini3.8flash` 的那个 | 新的 Gemini generateContent 连接。仓库目录里的 gemini-api 名字是 `gemini-3.8-flash`（`src/models` 的目录测试）。Antigravity 个人登录是否暴露同一个 id：未知。试点用列模型结果里实际有的 id | 无工具构造下能准入。截断则失败。不调用 `/v1internal:*` |
| `deepseek-flash` | 保持现有 deepseek 预设的 openai-compatible chat（`https://api.deepseek.com/v1`，`src/models/presets.ts`）。测试夹具里用过这个模型名；该名字今天是否仍由 DeepSeek 提供：未知，以账号实际模型为准 | 对照。不得被改到新 wire 上。它的 chat 回执行为与现在一致 |

试点记录放进 `validation/`，并写明命令、模型 slug、是否流式、
失败时的归类。不记录 token、key、auth 文件内容。
这一次试点通过也不把本文或统一 API spec 改成锁定。

## 验收（实现时，不是现在）

- 上文单元测试存在且针对新行为，不是把旧断言删掉。
- `codex-cli` 的证据拒绝仍然能在 v1 打出 `unavailable (evidence), excluded`。
- 新 profile 的上游路径与本文引用的官方 URL 一致。
- 回执、截断、本地/上游错误三类能在测试里分开。
- magpie 预设与 `openai-chat-v1` 的现有测试仍然通过。
- 真实试点的记录符合 UAA-L16 的写法之后，才可以讨论改锁定表。
  在那之前两篇 spec 都是 draft。

## 待 owner 定

1. 订阅登录第一刀用哪一种：witan 自己的 Sign in with ChatGPT 客户端
   （本文建议）、只读 access token，还是委托 Codex CLI 刷新？
   自己的客户端是否已经注册，本文标未知。
2. Gemini 第一刀是否只做文档中的 Gemini API（API key，以及 OAuth
   快速入门里的自有客户端），把 Antigravity 个人订阅
   （`oauth-personal`）留到 Google 公布 HTTP 契约之后？本文按「是」写。
3. 企业 Vertex（`aiplatform.googleapis.com`）进不进第一刀？
   Antigravity 文档点了这个主机。本文没有核对 generateContent 的
   企业路径，标未知，并把它放在范围外。
4. 预设 id 用 `codex-responses` 与 `gemini-generate`，还是改掉现有的
   `codex` / `gemini-aistudio`？本文保持旧 id 不动。
5. API key 的 Responses 是否改成也流式，以便只留一个解析器？
   本文按官方默认走非流式；套餐仍必须流式。
6. Gemini 的 `CONTINUATION` 是失败（本文），还是按官方长输出说明自动
   续跳？自动续跳会把一次审议调用变成多次计费。
7. `finishReason: OTHER` 维持现状（不因它失败），还是改成失败？
8. UAA-L16 的规模、轮次、额度上限、astra 是否点名。未写之前不跑试点。
   试点名单沿用这次的 `luna`、`gemini3.8flash`、`deepseek-flash` 是否
   就是要锁定的三个 id，也请确认。
9. 新传输 id 用 `openai-responses` 与 `gemini-generate`，还是扩展
   `gateway` 并同时改写 UAA-L06 的「恒为 gateway」？本文选新 id，
   以免直连回执被标成网关。
10. `chatgpt-account-id` 是否必须出现在 `api.openai.com/v1/responses`？
    本文引用的套餐页没有它。若 owner 有别的官方页要求该头，请指出，
    再写入 profile。
