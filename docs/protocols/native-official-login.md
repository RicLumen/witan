---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-11-02
applies_to: dev
---

# Spec：原生官方登录（Codex Responses 与 Gemini generateContent）

> 本文是草案，不是实现，也不是锁定。它记录这些 owner 决定：
> 用户要能在 witan 里直接配置 Codex 与 Gemini 官方 API，走各自的
> 原生官方登录，不把 magpie 当成必经网关。magpie 继续作为一条可选的
> gateway 路线存在。2026-11-01 的答复写在下面各节，已关闭的问题不再
> 列在文末。Antigravity 个人订阅不在采用范围内。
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
  或 `agy-internal-v1`（`/v1internal:*`）当成官方 wire。两条都是
  未文档化路径，不采用。前者是当前路由表里的改写；后者在源码里写明
  是按流量形状的临时表。
- 不读、不刷新 `~/.codex/auth.json`。新路线不使用 Codex CLI 的
  client id `app_EMoamEEZ73f0CkXaXp7hrann`，不调用
  `chatgpt.com/backend-api/codex`。
- 不借用 Antigravity 或 gemini-cli 的 OAuth client id。个人订阅登录
  判定为不满足，见 §2。不接 Vertex / `aiplatform.googleapis.com`
  （2026-11-01：范围外）。
- 不实现 Anthropic 生成。不改 `gemini-api` 这个已有的 AI Studio key
  传输（它继续拒绝自定义 `base_url`）。
- 不把 `pool_state: verified` 写进配置。证据绑定仍未落地（UAA-L08）。
  rpm/rpd 留在参与者上，不搬进 `quota_pool`。
- 不在本文宣称订阅剩余额度已知，也不宣称服务端没有工具。
- 按模型展示会话流的界面：owner 未决定。流式使它成为可能。本文不做。
- 不在本文跑真实试点。规模已由 2026-11-01 的 owner 写在测试计划里；
  试点记录仍未产生，UAA-L16 仍未满足。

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
- OpenAI API key：同一 URL、同一 Bearer 头。公开的创建示例可以不流式
  （[Responses create](https://developers.openai.com/api/reference/resources/responses/methods/create)）。
  `store` 省略或为 true 时，应用状态默认保留至少 30 天；`store: false`
  才要求不按该默认保留
  （[Data controls](https://developers.openai.com/api/docs/guides/your-data)）。
  2026-11-01：这条 wire 的 API key 模式也发送 `stream: true` 与
  `store: false`。套餐本来就要求这两项；API key 的流式是 owner 决定，
  不是套餐条款对 API key 的要求。

连接的 `endpoint` 只写 origin `https://api.openai.com`。profile 的
入站与上游都是 `POST /v1/responses`，不做路径改写。不发送
`chatgpt-account-id`（2026-11-01）。该头出现在现有
`codex-responses-v1` 里；套餐文档只写了 Bearer。新 profile 不加它。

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

两种模式都不发送 `tools`，都把系统说明放在 `instructions`，都设置
`store: false` 与 `stream: true`。`store: false` 用来避开默认的 30 天
应用状态保留；对 API key 这是 witan 的请求选择。两种模式也都不发送
`max_output_tokens`、`temperature`、`previous_response_id`
（2026-11-01）。套餐文档本来就把这些列在不支持字段里
（[Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)）。
截断只看 `status` / `incomplete_details.reason`，不靠自己设一个输出上限。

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

两条凭据都流式（2026-11-01）。witan 仍只在终端事件之后把一整段文本
交给审议。增量事件不是回答。回答文本只取 `response.completed` 所带
Response 上的 `output_text`。完成对象里没有这段文本，就失败，不用
增量拼出来的半段补上。流在 `response.completed` 之前结束：失败，
丢弃已经看到的增量。SIWC 是预览
（[Overview](https://developers.openai.com/siwc/token-sharing-open-source)、
[Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)）。
`gpt-5.6-luna` 能否经 SIWC 的 `GET /v1/models` 列出来，在真实调用之前
是未知。本文不把这个 slug 写成已经可用。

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

401 再试最多一次，只对 witan 独占的 SIWC 或 API 凭据，走 §3 的官方
token 端点。不读 `~/.codex/auth.json`，不用 Codex CLI 的 client id。

### 2. `gemini-generate-content-v1`

官方已写明、本文愿意当作 wire 的，是 Gemini API 的 generateContent
家族，不是 Antigravity 进程内部的路径。生成调用用流式方法。

- 方法与 URL：`POST https://generativelanguage.googleapis.com/v1beta/{model=models/*}:streamGenerateContent`
  （[Generating content](https://ai.google.dev/api/generate-content) 的
  `models.streamGenerateContent`）。示例带 `alt=sse`。
- 连接 `endpoint` 只写 origin
  `https://generativelanguage.googleapis.com`。
- 模型名放在路径里。profile 用一条模板，不用通配符：
  `POST /v1beta/models/{model}:streamGenerateContent`。`{model}` 只替换
  参与者的模型 id。id 含 `/`、`\`、`..` 或 `:` 则拒绝发送。官方格式是
  `models/{model}`，前缀由 profile 加上，不让模型字符串自己写路径。
- 2026-11-01：新传输都流式，所以不改走非流式的 `:generateContent`。
  非流式 REST 一轮最多 32,768 个输出 token；流式一轮可以更长，到顶且
  还有额度时官方给 `finishReason: CONTINUATION` 和 `continuationToken`
  （[Long decode](https://ai.google.dev/gemini-api/docs/generate-content/long-decode)）。
  续跳规则见下面的截断一节。Vertex / `aiplatform.googleapis.com` 不在范围内。

**Antigravity 个人订阅：不满足，不采用。** 这不是未知。

- [条款 §6](https://antigravity.google/terms/)：不得滥用或干扰服务，
  包括把服务用在非 Google 提供的产品上。用第三方软件、工具或服务访问
  本服务（条款举例：用 OpenClaw 配 Antigravity OAuth）构成违约，
  可以暂停或终止 Antigravity 和/或 Gemini CLI 账号。
- [FAQ](https://antigravity.google/docs/faq)：用第三方软件访问
  Antigravity 违反条款。`agy -p` 只用于直接脚本和 CI；把 `agy` 包进
  第三方编码代理或应用、或自动轮换账号，不在个人方案的支持范围内。
  FAQ 建议第三方改用 Gemini Enterprise 或 Google AI Studio 的 API key。
- 官方页面没有给出第三方可调用的个人订阅 HTTP 契约。仓库里的
  `agy-internal-v1`（`/v1internal:*`）是流量形状的临时表，未文档化，
  不采用。不借用 agy 或 gemini-cli 的 OAuth client id，不读钥匙串，
  不读 `~/.gemini/antigravity-cli/settings.json`。

Google AI Pro 是否包含 Gemini API 额度：未知。试点的 Gemini 参与者按
API 计费，不依赖这个答案。

**认证（只限文档写了的）**

- API key：生成示例把 key 放在查询参数 `key` 里
  （同上 Generating content 的 curl）。凭据是 witan 自己的 api-key
  记录，经 `auth_ref` 引用。不读 `~/.gemini/antigravity-cli/settings.json`，
  不读钥匙串。
- OAuth：只接受用户自己的 Cloud 项目 Desktop 客户端，按
  [OAuth quickstart](https://ai.google.dev/gemini-api/docs/oauth)。
  该页面向测试环境，scope 写的是
  `https://www.googleapis.com/auth/cloud-platform` 与
  `https://www.googleapis.com/auth/generative-language.retriever`，
  curl 示例用 `Authorization: Bearer` 加 `x-goog-user-project`。
  快速入门自己也说生产环境要另选合适的凭据。这不是 Antigravity
  个人订阅，也不是 agy / gemini-cli 的 client id。

**一轮 chat 怎么映射**

- `systemPrompt` → `system_instruction.parts[].text`（同页的 system
  instruction 示例）。
- user 消息 → `contents[]`，`role: "user"`，`parts[].text`。
- assistant 消息 → `role: "model"`。只放已经接受的完整回答文本。
- 不发送 `tools` / `tool_config`，也不发送 `temperature` 或 `top_p`。
  Gemini 3 指南要求温度保持默认 `1.0`，改低可能让推理变差
  （[Gemini 3](https://ai.google.dev/gemini-api/docs/generate-content/gemini-3)）。
  Gemini 4 与 Gemini 3.6 及以后会忽略自定义的 `temperature` / `top_p` /
  `top_k`，并在以后的版本里对它们返回 400
  （[Text generation](https://ai.google.dev/gemini-api/docs/generate-content/text-generation)）。
  3.x 文档把这三项写成不再建议
  （[Gemini 3.5 notes](https://ai.google.dev/gemini-api/docs/generate-content/whats-new-gemini-3.5)）。
  witan 因此不发送它们，而不是声称每一个 Gemini 3 模型今天都会拒绝该字段。
- 不设置 `includeThoughts`。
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
- `CONTINUATION`：按官方长输出说明续跳（2026-11-01）。同一请求加上
  `continuationToken`，不要把这一跳的文本写进下一跳的 `contents`
  （token 自己带着模型状态，见 Long decode）。思考占满一跳、正文为空，
  是进度，不是回答，继续下一跳。每一跳的用量单独记在回执里（多出来的
  计费跳不能折成一个看不出次数的总数）。某一跳缺了某个用量字段，
  这一跳该字段保持未知，不填 0；总和只在每一跳都报了该字段时才加总，
  否则总和也是未知。
- 最终 `STOP`：才把各跳已经完成的非 thought 文本按顺序拼成回答。
  拼完仍是空文本则失败（与现有「Gemini returned empty response」相同）。
- 最终 `MAX_TOKENS`、内容过滤、或 `OTHER`：失败，不返回已经拼出的文本。
  `OTHER` 的官方含义是未知原因；2026-11-01 起它直接是错误，不交给审议。
  `IMAGE_SAFETY` 仍走现有内容过滤集合。Long decode 允许在 `MAX_TOKENS`
  时提高 `max_output_tokens` 再续；本文不提高上限，最终截断即失败。
- 流在第一跳拿到 `continuationToken` 之前断开：失败，不自动重发整次
  生成。已有 token 之后断开：丢掉该跳还没确认的增量，用上一个 token
  再请求。续跳本身失败，则整次失败，不返回已拼文本。
- `finishReason` 缺失：不推断为截断（`stop-reason.ts` 的现规则）。
  缺失和显式的 `OTHER` 不是同一件事。

**流式**

生成走 `streamGenerateContent`。增量不是回答。可用性检查若需要列模型，
用官方的列模型请求，不发起生成（与现有 `gemini-api` 的预检同一原则：
预检不花生成额度）。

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

2026-11-01：Codex 订阅只走 OpenAI 给开源、本机应用写的 Sign in with
ChatGPT 流程。不读、不刷新 `~/.codex/auth.json`，不使用 Codex CLI 的
client id `app_EMoamEEZ73f0CkXaXp7hrann`，不调用
`https://auth.openai.com/oauth/token` 上的那条现有刷新器，也不调用
`chatgpt.com/backend-api/codex`。现有 `CodexRefresher` 与
`codex-auth-json` 导入留在代码里，直到实现 PR 改它们；这条新路线
不得接上它们。UAA §8.2 对那条旧路径的「官方登录不满足」仍然有效。

流程以这些官方页为准：
[Overview](https://developers.openai.com/siwc/token-sharing-open-source)、
[Sign in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)、
[Token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)、
[Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)、
[Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)。

- 每个 host 在第一次登录前生成并持久化一个 `ext_agent_host_id`。
  owner 选用文档里的受支持形式 `urn:uuid:` 加一次生成的 UUID，
  不是邮箱或用户 id。官方更建议 JWK thumbprint URI；UUID 形式仍被
  接受。重启或再次登录不新造 host id。
- 第一次注册的授权请求使用 `client_id=dynamic_agent_client`。
  这只是注册入口。回调里的已签发 id（文档示例形如 `oaiapp_...`）
  才写入该账号的注册记录，以后的登录和换 token 都用它。
  回调没有签发 id，注册算未完成。不要把 `dynamic_agent_client` 存成
  连接的 client id。
- `agent_name_hint=witan`，只出现在初次动态注册请求里。
- PKCE：`code_challenge_method=S256`。每次尝试新的 `state`、`nonce`、
  verifier。
- 授权：`https://auth.openai.com/api/accounts/authorize`。
  换 token：`POST https://auth.openai.com/api/accounts/oauth/token`，
  表单编码的 `authorization_code`，带签发的 `client_id`、`code`、
  `code_verifier`、同一个 `redirect_uri`、同一个 `resource`。
  没有 client secret。
- 回调：`http://127.0.0.1:<port>/auth/callback`。端口可以变，
  scheme、host、路径不能变。不用 `localhost`。先听端口再打开浏览器。
  同一次尝试里，授权和换 token 的回调 URI 必须逐字相同。
- `scope`：`openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`。
  `resource=https://api.openai.com/v1`。
- 换到的 token 里要有 `chatgpt.tokens.use.direct` 才可以推理。
  只有合法的 ID token 不够。ID token 按该文档校验签名、issuer、
  audience（签发的 client id）、过期和 nonce。
- 访问 token 一小时（`expires_in: 3600`）。刷新 token 30 天。
  每次成功的 `grant_type=refresh_token` 换发一把新的 refresh token，
  重新计算 30 天（Token reference）。成功后把 access、过期、scopes
  和 refresh 一起替换。请求若可能已经到达 token 服务器，刷新失败不把
  旧 refresh token 再送一次。能证明请求没有到达 token 服务器的连接失败不换掉
  refresh token，凭据保持 ready，退避后再用同一把 token 刷新。
- 凭据放在 `~/.witan`（现有 `WITAN_AUTH_DIR`，默认
  `~/.witan/auth`）。Unix 上文件权限 `0600`，原子替换。不进 git，
  不进日志。这是 witan 自己的会话，不是 Codex CLI 的文件。
- 推理只打 `POST https://api.openai.com/v1/responses`，
  `stream: true`，`store: false`。模型列表只打
  `GET https://api.openai.com/v1/models`。只有 `response.completed`
  是回答。`response.incomplete` 与 `response.failed`（含
  `subscription_sharing_usage_limit_exceeded`）失败，不用部分文本。

不采用「借用 Codex CLI 身份」的做法。cc-switch 自己的手册把 Codex
OAuth 反向代理写成反向工程，并警告可能违反 OpenAI 条款、带来账号限制
（[2.1-add.md 第 402–410 行](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/2-providers/2.1-add.md)）。
magpie 若把已登录的 Codex CLI 当作上游身份，本文同样不采用。
本文不读 magpie 的配置，也不把 magpie 的实现细节写成事实。

API key 仍走现有 `witan auth add-api-key`：秘密从 stdin 进 witan 存储，
连接用 `mode: credential`、`scheme: bearer`、`credential_ref`。
预设不写占位 key。API key 没有 refresh 轮换。

Gemini 只用 API key，或用户自己的 Cloud 项目 Desktop OAuth 客户端。
不导入 Antigravity 钥匙串。Google 对那份 Desktop 客户端的 refresh
token 是否一次一换，官方快速入门没有写成 Codex 那种轮换，标未知；
witan 仍不与 agy 或 gemini-cli 共享那份凭据。

`~/.witan` 在用户自己的机器上，符合 SIWC 条款里「本地、用户控制」
这一句的字面方向。同一存储放到远端托管环境则不符合该句所写的
「不得放在远端或托管环境」。本文的试点只考虑用户本机。
401 再试最多一次，且只对 witan 独占的这份 SIWC 或 API 凭据。
再试走上面的官方 token 端点，不碰 `~/.codex`。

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

2026-11-01：`codex-responses` 与 `gemini-generate` 是新增 id，
与现有 `codex`、`gemini-aistudio` 并列，不替换它们。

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
| UAA-L06 | 2026-11-01：不扩展 `gateway`。这句话保持「`gateway` 恒为 `gateway`」。新传输的 `source` 固定 `direct`，配置改不了 |
| UAA-L07、L08、L09 | 不放宽。新连接的池状态仍不能是 `verified` |
| UAA-L10、L11 | magpie 预设不动，仍不读 magpie 配置 |
| UAA-L12 | 新传输的错误正文同样是固定短句 |
| UAA-L13 | 只覆盖 witan 独占的会话。共享 CLI 会话不允许走这个刷新器 |
| UAA-L14、L15 | 新回执要出现在 v1 与 v2 的 CLI 和 MCP 里，字段与账本一致 |
| UAA-L16 | 仍未满足：试点还没跑，mock 不能代替。2026-11-01 已写下规模，见测试计划。实现可以按那一组参数跑，不必再等一次规模决定 |
| UAA-L17 | 本文不把 §8.2 的任何格子改成「满足」。SIWC 流程被真实调用并记录之后，才能重写「接口支持方式」的证据。Antigravity 个人订阅在本文是不满足，不写回那张表的未知格 |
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
  请求体没有 `tools`、没有 `chatgpt-account-id`、没有
  `max_output_tokens` / `temperature` / `previous_response_id`；
  Responses 两种凭据都含 `store: false` 与 `stream: true`；
  Gemini 走 `streamGenerateContent`，请求里没有 `temperature` / `top_p`。
  路径不是 `/backend-api/codex/responses`，也不是 `/v1internal:*`。
  授权与换 token 不使用 `app_EMoamEEZ73f0CkXaXp7hrann`，
  也不读取 `~/.codex/auth.json`。
- 回执：用量分项对上表；缺项不是 0；`reportedModel` 缺省为 null；
  `source` 为 `direct`。Gemini 续跳时每一跳单独记用量。
- 截断：`incomplete`、最终 `MAX_TOKENS`、`OTHER`、内容过滤、
  流在成功终端事件之前结束，都不返回部分文本。`CONTINUATION` 会再请求，
  直到最终状态；最终不是 `STOP` 时已拼文本不交出。断言错误对象上没有那段文本。
- 错误：连接拒绝不使用 `UPSTREAM_ERROR`；HTTP 500 才是上游；
  401 是 `UPSTREAM_AUTH_REJECTED`；消息里没有响应 body。
- 刷新：SIWC 刷新打 `https://auth.openai.com/api/accounts/oauth/token`，
  client id 是签发的 `oaiapp_…`，成功后整份替换。401 再试最多一次。
  新路线的测试里不出现对 `~/.codex/auth.json` 的读或写。
- 准入：`codex-cli` 仍是 `evidence` 失败；新传输 `toolPolicy === 'disabled'`
  且没有 binding 也能通过。v1 排除、v2 阻断的现有用例保持。
- 预设：`codex-responses` 与 `gemini-generate` 写出上表；不写密钥；
  旧 `codex`、`gemini-aistudio`、`magpie`、`deepseek` 的断言不变。
- 类型：新测试文件能过 `tsc -p tsconfig.tests.json --noEmit`。

**真实试点（UAA-L16；2026-11-01 owner 已写下参数，本文仍不跑）**

实现之后按这组参数跑，不必再等一次规模决定。没有额度上限。不点名
astra。轮次一直加到再加一轮不再有帮助为止。rpm/rpd 留在参与者上。

| 参与者 | 路线 | 断言 |
| --- | --- | --- |
| `luna` | Codex，只走 SIWC 的 Responses。模型 slug 用该账号 `GET /v1/models` 里实际列出的一个。`gpt-5.6-luna` 是否在列里：未知，试点前先看这次列表 | 不再出现 `unavailable (evidence)`。回执 `source` 为 `direct`。不完整则该参与者失败，记录里没有半段正文。不读 `~/.codex/auth.json` |
| `gemini3.8flash` | 官方 Gemini API（`generativelanguage.googleapis.com`），按 API 计费，不用 Antigravity 个人订阅。仓库目录里的 gemini-api 名字是 `gemini-3.8-flash`。试点用列模型结果里实际有的 id | 无工具构造下能准入。最终截断或 `OTHER` 则失败。续跳记在回执上。不调用 `/v1internal:*` |
| `deepseek-flash` | 保持现有 deepseek 预设的 openai-compatible chat（`https://api.deepseek.com/v1`，`src/models/presets.ts`）。测试夹具里用过这个模型名；该名字今天是否仍由 DeepSeek 提供：未知，以账号实际模型为准 | 对照。不得被改到新 wire 上。它的 chat 回执行为与现在一致 |

试点记录放进 `validation/`，并写明命令、模型 slug、流式、续跳次数、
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

## 仍未知

2026-11-01 已关闭的选择不再列在这里。下面两项没有官方句子可以写成满足
或不满足，真实调用之前保持未知：

1. `gpt-5.6-luna` 是否出现在 SIWC 的 `GET /v1/models` 里。试点的
   `luna` 使用那次列表里的实际 slug，不在本文写死。
2. Google AI Pro 是否包含 Gemini API 额度。试点的 `gemini3.8flash`
   按官方 Gemini API 计费，不依赖这项。

无工具的多轮 REST 要不要回放 thought signature，思考文档没有对
「不带函数声明」写成必须或不必。上游若因此拒绝，调用失败，不删历史
再重试。这不是待 owner 选择的产品问题。

## Slice 2 补记（规范没写、实现时定下的）

2026-11-02，`gemini-generate` 这一条。本文仍是 draft。下面只记规范没有句子的格子；`CONTINUATION` 续跳、最终 `MAX_TOKENS` 不提高上限、`OTHER` 与安全类 `finishReason` 直接失败，都按上文，不在这里改。

1. 请求 JSON 用 Generating content 参考里的 JSON 名：`systemInstruction`、`continuationToken`、`generationConfig.thinkingConfig.thinkingLevel`。上文的 `system_instruction` 是同一字段的 proto 名。不另发一份 snake_case。
2. `messages` 里的 `system` 角色并进 `systemInstruction`，不写成 `contents` 的一轮。Gemini 的角色只有 `user` 和 `model`。
3. 不发送 `maxOutputTokens`。续跳只在 `finishReason` 为 `CONTINUATION` 且这一跳给出了新的 `continuationToken` 时发生。最终 `MAX_TOKENS` 即使带着 token 也不再请求，也不把上限调高。
4. 一次调用共用参与者的那个截止时间，不按跳重置。超时失败，不交已拼文本。
5. 已完成跳的上限是 32。这是循环守卫，不是输出预算。到了仍是 `CONTINUATION` 则整次失败。
6. 流里提前出现的 `continuationToken` 确认该点之前的非 thought 文本。流在 `finishReason` 之前断开：还没有 token 则失败且不重发；已有 token 则丢掉尚未确认的增量，用该 token 再请求一次。这一次再断开，整次失败。HTTP 错误不是这种断开，不靠 token 再试。401 仍只再试一次认证。
7. 回执 `hops` 只记已经拿到 `finishReason` 的跳。没走完的断开不记成一跳。`modelVersion` 的最后一个非空字符串写入 `reportedModel`；`responseId` 同样取最后一次非空值。都没有则 `reportedModel` 为 null。
8. 用量里非有限或负数的分项当作没报，不写成 0。
9. `finishReason` 为 `OTHER` 是 `GenerationCallError`（code `OTHER`）。`promptFeedback.blockReason` 仍走内容过滤，包括 block 原因 `OTHER`。没列入上文的其它 `finishReason`（例如函数调用类）整次失败，不交文本。
10. 有非 thought 文本、同时有 function call：交出文本，不执行调用。只有函数调用、没有文本：失败，错误里不带参数。
11. API key 只放查询参数 `key`，不放 `Authorization`，也不放 `x-goog-api-key`。OAuth 用 `Authorization: Bearer`。Cloud 项目号用凭据上的 `accountId`，有则写 `x-goog-user-project`，没有不编一个。
12. 不新做浏览器登录。API key 走既有 `witan auth add-api-key`。OAuth 走既有 `witan-oauth-v1` 导入，`providerProfile` 为 `gemini-oauth`，用户自己的 client id / client secret 写在 oauth 值的 `googleClientId` / `googleClientSecret`（登出时随 value 清掉）。刷新只打 `https://oauth2.googleapis.com/token`。响应里没有新的 refresh token 就留着原来的；失败不把旧的再送一次。Codex CLI 的 client id、`dynamic_agent_client`、`oaiapp_` 前缀不能存成这份 client id。不读取 `~/.gemini`。
13. 列模型时 400、401、403 都是 `no_auth`。生成中的 401 再试一次；403 不重试，直接 `UPSTREAM_AUTH_REJECTED`。刷新失败（没有 refresher、要重新登录、结果不确定、退避中）也记成这一次的 `UPSTREAM_AUTH_REJECTED`，正文用固定短句。
