---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-11-01
applies_to: dev
---

# Spec：统一 API 接入（Unified API Access）

> 本 spec 记录 2026-10-26 讨论形成的 provider 层原则：
> **订阅与真 API 一律以 API 形态进入 witan**，provider 层只对连接编程。
> 它不推翻 `cli-zero-tool-proof.md` 的 CLI 受限读政策，而是给 API transport
> 参与者补上缺失的契约，并把旧政策中三处过宽的表述收窄（见 §6）。
> **状态仍是 draft。** S0–S4 的代码已在 `dev` 落地并随 v0.7.0 发布，
> 但下面的「生产就绪验收」没有全部满足。锁定须由 owner 逐条确认；
> 确认前不得宣称 magpie 预设、gateway transport 或原生订阅已可生产接入。
> 复核基线：`dev` `d59370b`（CHANGELOG #84，2026-10-31）。证据是仓库内
> 测试与源码，不是真实账号，也不是一台开着的 magpie。

## 目标

- provider 层只看到一种接入形态：端点 + 认证引用 + wire 协议
  （Chat / Responses / Anthropic / Gemini 兼容），不管背后是真 API
  还是订阅经网关/代理转成 API。
- 两条路径在 provider 层汇合：(A) magpie 导入预设（可选），
  (B) witan 原生登录（默认、地基）。一次合议里可混用，
  引擎不区分参与者来自哪条路。
- 认证通道与限制配方在代码层面分开职责、生命周期与配置，
  但准入时仍验证两者的组合（组合安全条件不因分开而消失）。
- 回执与配额语义说死：回执模型是“回执所报”，不是服务身份认证；
  订阅剩余额度未知时展示未知，不视作无限。

## 范围

- 连接模型、认证通道、限制配方、回执、配额、magpie 导入规则、
  原生认证生命周期、v1/v2 集成、旧配置迁移。
- 审议协议语义不变（v1 轮次、v2 六阶段、投票、判定、v2 整场阻断均不改）。

## 非目标

- 不改变 CLI 受限读政策本身（见 `cli-zero-tool-proof.md`）；本 spec
  只划定它的适用边界：本地 CLI 参与者。
- 不承诺网络命名空间隔离（netns 口径待定）；代理路由不等于网络隔离。
- 不把 magpie 的插件默认并发数（codex 账号约 5–6 通）写成 witan 契约；
  该数值为插件默认近似值，未按当前账号与版本核实。
- 不做网关日志事后对账（可选后续）；第一时间的账本只记 witan 可见尝试。
- 不做 TUI，不做逐模型对话展示界面。
- 生产生成范围仅 chat（owner 决定，见 UAA-L19）。responses、Anthropic、
  Gemini 的生成路径不在本 spec 的生产范围内。路由表可以存在；
  它们不是生成实现，本条「范围外」也不表示这三条路径已经可用。
  2026-11-02 的 owner 决定另开草案，要在 witan 内直接配置 Codex 与
  Antigravity/Gemini 的官方登录（[native-official-login](native-official-login.md)）。
  该草案未实现前，本条与 UAA-L19 仍描述当前代码。Anthropic 生成仍不在该草案内。

## 定义

### 连接（Connection）

连接是 provider 层唯一看到的接入单位，由 `connection_ref` 引用：

- `endpoint`：网关或上游地址（如 magpie 的 `127.0.0.1:3425`）。
- `wire_protocol`：Chat / Responses / Anthropic / Gemini 兼容中的一种；
  “OpenAI 兼容”不自动代表支持 Responses，须按真实协议定义能力。
- `auth_ref`：认证引用（非秘密本身）。可以是 API key 引用、OAuth 会话
  引用或网关连接声明；秘密本身只存在于认证存储或网关/代理侧。
- `quota_pool`：声明的池身份 + 证实状态（已声明 / 已证实 / 未知）。
  “已证实”须有证据标准（见 §5 配额池证实规则）：证据来源、
  绑定的连接及路由配置、证明的是单次尝试还是持续固定路由，
  以及路由变更或跨池 failover 后如何撤销证实状态。
  该标准还没落地。当前加载器不接受机器值 `verified`（UAA-L08）；
  没有证据绑定时，配置里不能出现这个词。
  仅凭“配置里存在账号 A”不能证明当前请求一定由 A 承担；
  允许 failover 时，单次账号观测也不能证明整个连接始终属于该池。
  须区分“配置声明的池”与“实际归属已确认的池”。
- `capability`：模型、原生 reasoning 档位、工具能力（API transport
  为无工具构造通过，见下）。
- `visibility`：回执可见性，`direct`（直连上游）或 `gateway`（经网关回执）。
  它是连接上的声明，不能改写传输判定的回执 `source`（UAA-L06）。

### 认证通道（Auth channel）

凭据的持有、刷新与注入点。真实凭据只留在 host 侧认证存储、
host 认证代理或用户自己的网关里，永不进入模型可读面。
认证通道本身不证明限制配方；两者组合才构成准入条件。

### 限制配方（Confinement recipe）

**仅适用于本地 CLI 参与者**：工具限制、文件系统视图、会话隔离、
网络策略的组合。每个 CLI 实现（claude-code、codex-cli、……）各自由
自己的配方 + 配对证据证明，证据不可跨实现借用。
API transport 参与者没有本地进程与文件系统视图，不适用配方，
适用 §4 的 API 隔离规则。

### 回执（Receipt）

一次实际尝试的可审计记录，字段：

- `requestedModel`：witan 请求时写的模型名。
- `reportedModel`：回执里报的模型名，可空。**字段名刻意不用
  `actualModel`**：回执模型不是服务身份认证。
- `usage`：输入 / 输出 / 缓存 / 推理 token 分项 + 计数口径；
  缺失保持未知，不填零。
- `response_id`、`source`（`direct` / `gateway` 回执）、`visibility` 标注。
- `attempt_id`、`connection_ref`、预算扣账与回执用量的区分
  （`reserved` / `settled` 保留，语义不变）。

语义规则（§5 展开）：不一致标出但不推断为 fallback；
一致不证明没有 fallback；回执字段缺失时 `reportedModel` 保持空，
展示层才回落请求名（回落值不得写回 `reportedModel`）。

### 配额（Quota）

- `billing_type`：按量（API）或订阅权益（限速 + 周期额度）。
- 订阅池：窗口、reset、观测来源与时间；没有上游观测时剩余额度为未知。
- 预算（T_upper 预留）仍为运行约束，不等于订阅余额，不宣传为准确账单。
- 现有 `quota_group`（共享调度计数、限速、冷却）可复用，但只有
  RPM / RPD，须扩展订阅窗口、剩余额度与并发约束字段后才可表示订阅池。

## 设计

### 1. Provider 层只对连接编程

- 参与者配置引用一个连接（`connection_ref`）+ 一个模型名；
  transport 分两类：API（`toolPolicy === 'disabled'`，按构造通过，
  现有 `isAdmissibleProvider` 语义保留）与 CLI（须持验证证据）。
- 不得强制所有 API 提交 CLI 证据；不得以 `sandboxed` 自动放行
  新策略的适配器；不得复用 `disabled` 标记通过受限读适配器。
- `AIProvider.chat()` 只返回 `Promise<string>` 的现状必须改：
  增加逐尝试结构化结果（如 `ProviderReply { text, receipt }`），
  否则模型与 usage 在适配器层即被丢弃，账本无从记起。

### 2. 连接配置与配方配置分离，旧配置迁移

UAA-L18 的落地形状如下。锁定行的测试名指向这个形状。它不是生产批准，也不是证据绑定。

连接对象（`ConnectionConfig`）携带：

- `endpoint`：http(s) origin，不带路径。
- `wire_protocol`：wire。不另起一个 `wire` 字段。
- `route_profile`：路由表。gateway 生成仍只接受 chat（UAA-L01、UAA-L19）。
- `auth_ref`：四态认证引用。秘密不进这个对象。
- `quota_pool`：池身份，字段与参与者配额里的池描述相同，不含 rpm/rpd。
  `pool_state` 只有 `declared` 与 `unknown`。`verified` 仍拒绝（UAA-L08）。
  magpie 预设写 `{ pool_state: unknown }`。实时窗口仍是 magpie 所报，
  不写入 `quota_pool.remaining`，也不把报告当成核验。
- `capability`：`generation` 为 `chat` 或 `none`，`tools` 为 `none`。
  `chat` 只表示这条连接允许的生产生成是 chat，不新增 responses、
  anthropic、gemini 生成。wire 不是 chat 时，`generation` 不能是 `chat`。
  可选 `models` 与 `reasoning_efforts` 只是名称，不是第二条生成路径。
  省略时，chat wire 补 `{ generation: chat, tools: none }`，其它 wire 补
  `{ generation: none, tools: none }`。
- `visibility`：`direct` 或 `gateway`。省略时补 `gateway`。gateway
  参与者的连接若写成 `direct`，加载器拒绝。回执 `source` 仍由传输决定。
- `call_timeout_ms` 仍在。CLI 认证代理还可写 `proxy_env_var`：沙箱里
  CLI 读取 base URL 的环境变量名。

`restricted_read` 只留沙箱目录：`home_dir`、`cover_dirs`、`keep_dirs`。
`proxy_url` 与 `proxy_env_var` 不属于这个对象。claude-code 要沙箱时，
参与者的 `connection` 指向一条连接，其 `endpoint` 就是代理 origin。

旧文件仍要能加载。加载后只有这一种内部形状，调用方不再读旧字段：

- 没有连接的参与者继续用自己的 `quota`（含 rpm/rpd 与池字段）调度。
  有连接时，池字段以 `quota_pool` 为准；两边都写了且
  `billing_type` / `pool_state` / `window` / `reset_at` /
  `max_concurrency` 不一致则拒绝。调度与冻结读合并结果：rpm/rpd
  来自参与者，连接声明了的池字段用来覆盖。
- 混写的 `restricted_read`（代理与目录在一起）仍可读。claude-code
  把代理收进连接 `proxy-<参与者 id>`：wire `anthropic`，profile
  `anthropic-messages-v1`，`capability.generation: none`，
  `visibility: gateway`，`quota_pool.pool_state: unknown`，auth
  `mode: none`。目录留在 `restricted_read`。这条连接不能用来做 chat
  生成（工厂仍拒绝非 chat wire）。其它 transport 上的混写仍是原来的
  警告，codex-cli 仍是加载期硬拒绝；不为它们新建连接。
  代理 URL 必须是不带用户信息的 http(s) origin，才能放进 `endpoint`。
- openai-compatible 的 magpie 配置原样加载，不改写成 gateway（UAA-L10）。
- 参与者上的 `receipt_source` 仍接受，且不进入回执（UAA-L06）。

绑定仍是一个 `configHash`，不另存三套散列，也不改证据记录的格式。
散列正文分成两段再合在一起：`recipe`（目录、二进制、参数、wrapper
版本）和 `auth`（代理 endpoint、环境变量名）。wrapper 版本写进
`recipe`。版本或其中任一段变了，旧证据对不上，必须重新验证。
这是本迁移定的规则：以前「只改 wrapper 会不会使旧证据失效」没有证实；
现在会失效。

`wrapper.ts` 不再默认 `ANTHROPIC_BASE_URL`。调用方必须传入环境变量名。
claude-code 在连接没写 `proxy_env_var` 时仍用这个名字，因为这是该 CLI
读取的变量，不是 wrapper 的内置上游。`extraEnv` 不能覆盖 `HOME`、
`PATH`、`TMPDIR`、`LANG` 和代理变量名；覆盖是启动失败，不是静默改掉沙箱。

### 3. 认证代理通用化

- 通用认证/网关在 `src/gateway/`（`admission/proxy.ts` 适配层已删除）；保留精确路径白名单、
  固定目标与头过滤（Host / Connection 命名头 / Proxy-Authorization 双向过滤）。
- 新增：按上游选择认证头、路径转换（如 Codex 路径替换、agy
  `/v1internal:*` 方法映射）、动态取凭据接口。
- 原生认证生命周期（S3 验收）：安全存储、单次并发刷新、原子更新、
  失效重登、路径映射、协议选择、注销、错误脱敏；验收必须包括过期、
  刷新竞争、刷新失败、重启恢复、请求取消，**不止于“当前 token 返回 200”**。
- 现状提醒：当前代理为静态 `apiKey`、同时写 Bearer 与 `x-api-key`、
  路径只拼接；codex 订阅试验只证明一次认证通道成功，不证明生命周期能力，
  也不证明纯 API 客户端已端到端成功。

### 4. API 参与者隔离规则（替代全局沙箱表述）

- API 参与者隔离的是：消息、输入快照、会话标识、调用状态。
- 凭据与连接池可按契约共享；不要求每个 API 调用各建进程、目录与挂载。
- 网关或上游的服务端工具、持久会话、额外状态不在 witan 证明范围内；
  “witan 没有本地工具执行能力”不等于“网关/上游没有服务端工具”。
- v1/v2 集成：v1 的实际尝试接入同一记录机制（只改 v2 会遗漏
  item 8 所走路径的账本）；冻结连接身份、协议、配额组、配方身份，
  恢复时重新解析认证与核验；认证只存引用，不存 token；
  v2 整场阻断语义不变，不得把阻断改成排除后继续。

### 5. 回执语义（展示层与账本层共用）

- 显示层直接用回执的模型与用量，但表述为“回执所报”，不宣称
  真实服务模型或完整订阅消耗已证实。
- 请求栏与回执栏并列；不一致标“不一致”，不直接标“换模型”
  （`codex/<model>` 与上游裸模型名不同可能只是换名）；
  一致不标“已证实无 fallback”。
- 回执字段缺失时，`reportedModel` 保持空，展示层才回落请求名，
  并标注“回执未报”；回落值不得写回 `reportedModel`，不得丢失缺失信息。
- 网关回执默认只确认“网关所报”：当网关已把请求名写入 `model` 字段时，
  witan 仅凭该字段与 `source=gateway` 无法区分“上游确实报告”与
  “网关补值”；没有额外来源信息时，上游是否报告应为“未知”。
  只有来源元数据明确证明缺失时，才标注“上游未报”。
- 这三种标注是独立事实，不是一个互斥枚举（UAA-L05）：
  `reportedModel === null` 展示「回执未报」；回执字段
  `upstreamReported === false`（chat JSON 的布尔 `upstream_reported`
  证明上游没报模型名）展示「上游未报」，可与「回执未报」同时出现；
  `source === gateway` 且没有这份元数据时展示「上游是否报告未知」。
  `upstreamReported === true` 只取消后两则，不另写「上游已报」。
  非布尔的 `upstream_reported` 不是证明，字段保持缺省。
- 用量 `basis === reported` 时，展示标签按 `source` 分开：`gateway` 为「网关报告」，`direct` 为「直连报告」，`unknown` 为「来源未知」。直连和未知不再共用「回执报告」。`basis` 为 estimated / unknown 时仍是「估算」/「未知」，与来源标签不是同一件事。
- 回执 `source` 由传输判定，参与者配置 `receipt_source` 不能改写
  （UAA-L06）。`gateway` transport 恒为 `gateway`。
  `openai-compatible` 仅在没有自定义 `base_url` 且没有
  `OPENAI_BASE_URL` 时为 `direct`，否则为 `unknown`。加载器仍接受
  旧的 `receipt_source` 值，以免旧配置无法加载；该值不进入回执。
- 一个 witan 请求可能对应多个网关重试，最后一份 usage 未必包含
  全部消耗；账本覆盖的是 witan 可见尝试及网关返回值，不得冒充已计量。
- 旧记录迁移：`persistence/stores.ts`、`deliberation/checkpoint.ts`
  扩展配额快照、usage 校验与冻结投影，提供旧记录读取路径。

**配额池证实规则：**

- 证据来源须记名：网关配置、路由约束、单次账号观测、带来源的
  扩展回执等；“配置里存在账号 A”本身不是当前请求的归属证据。
- 绑定的连接及路由配置须冻结：证实状态绑定连接身份 + 路由配置版本，
  配置变更即重新评估。
- 证明范围须区分：单次尝试归属（仅证明该次调用）与持续固定路由
  （须路由配置禁止跨池 failover，或 failover 限定在同一池内），
  后者方可把整个连接标注为“实际归属已确认的池”。
- 撤销：路由变更、跨池 failover 观测、配置变更 → 证实状态撤销回
  “已声明”或“未知”，并审计；撤销前已结算的用量归属不追溯改写，
  但须标注其证据状态。
- 当前代码（UAA-L08）只做了拒绝，没有做上面的证据对象：加载器与
  账本写入都不接受 `pool_state: verified`。已经写进 quota.json、
  断点或 jobs.json 的 `verified` 读回来是 `declared`，因为这个词
  从来不是证据。撤销规则要等证据绑定落地才有东西可撤。

### 6. 三处过强表述的纠正（本 spec 为准）

- **全局沙箱**：收窄为“仅本地 CLI”。旧文档中“每次调用都有进程沙箱”
  一类的表述，在 API 路线下不成立，以 §4 为准。
- **回执模型即真实服务身份**：不成立。以 `reportedModel` 为准；
  仅凭当前定义的标准模型及 usage 字段不能确认 fallback 或账号归属；
  额外路由证据、带来源的扩展回执或网关日志能否确认，需另行验证。
  （旧表述“只在网关日志里”过于绝对，已废止。）
- **同前缀即同池**：仅在固定同一账号路由时成立。没有路由约束或
  账号证据时，实际归属未证实；不得从模型前缀擅自确认账号池。
- 其余旧原则不变：代理路由不等于网络隔离；认证试验成功不等于
  CLI 准入；API 化不推翻 slice 1（保留其安全边界与恢复语义，
  抽离通用认证，CLI 配方转为可选接入能力，不再是所有订阅接入的必经路径）。

### 7. magpie 导入预设规则

- 机制：复用既有 preset 机制，不另起导入器，也不读 magpie 的
  配置文件（`providers.json`、`logins.json`、`caller-keys.json`、
  `settings.json`）。`witan models --preset magpie` 写入一条
  `connections` 条目（origin `http://127.0.0.1:3425`、wire `chat`、
  route profile `openai-chat-v1`、`quota_pool.pool_state: unknown`、
  `capability` 为 `{ generation: chat, tools: none }`、
  `visibility: gateway`）、一条四态 `auth` 声明，以及
  `transport: gateway` 的 source 参与者（`connection` 指向该条目，
  不写 model、不写 `api_key`、不写 `quota_group`、不写
  `receipt_source`）。本机 loopback 的声明是 (a) 显式 `mode: none`。
  其它地址写成 (c) `mode: unknown`，不可准入；远程访问要由用户用
  既有 `witan auth add-api-key` 放入 bearer，再把声明改成 (b)
  `mode: credential` + `scheme: bearer` + `credential_ref`。
  发现走连接 origin 的 `GET /v1/models`，不把该路径加进 host
  转发白名单；生成仍只走 chat 路由（UAA-L19）。Host 转发的头过滤
  （UAA-L12）不放宽。选择解析仍按首个 `/` 切分 source，参与者 id
  由网关模型名消毒生成（如 `magpie-codex-gpt-6.1-sol`）。名为
  astra 的模型没有单独分支。配额读 `GET /v1/magpie/quotas?kept=1`
  （magpie 已持有的快照，不在调用路径上等待厂商），窗口只展示
  magpie 实际给出的 `used`、`resetsAt`、`unit`，以及存在时的
  `limit` 与 `balance`；`QuotaWindow` 没有 `remaining` 字段，
  witan 不补一个。展示标明 magpie 所报，`pool_state` 保持
  `unknown`。回复头 `X-Magpie-Provider` / `X-Magpie-Model` 记在
  回执上，标为网关所报，不当作归属核验。旧的 openai-compatible
  magpie 配置仍按原样加载。
- 只导入非秘密连接与模型配置：网关地址、模型列表、wire 协议、
  网关认证声明（见下）。显式声明缺失或不支持状态不得用假 key
  转成可用。本预设不写占位 key。
- 网关认证声明的最小状态（导入与准入共用）：
  (a) 显式无认证；(b) 受支持认证方式 + 对应凭据引用；
  (c) 未知或未配置；(d) 已配置但凭据引用缺失或方式不受支持。
  (c)(d) 不得准入为可用；“凭据不迁移”须区分两类秘密：
  上游订阅 token 留在网关，witan 访问网关所需的客户端秘密另行配置，
  导入仅保留非秘密方式与引用。
- 凭据不迁移：magpie 网关继续持有与刷新其订阅 token；
  witan 只对网关说话，不碰 token。
- 导入不推断账号池：模型前缀（如 `codex/`）只作名字映射，
  不作池归属证据；池身份须另有路由约束或账号证据，否则为未知。
- 前提：网关进程开着；网关挂了，走它的参与者一起不可用
  （可用性问题，不是并发问题）。
- 协议缺口提醒：`GeminiApiProvider` 拒绝自定义 `baseURL`；
  `anthropic-api` 在 loader 不被接受、factory 也未实现；
  “三种兼容协议均可用”不在生产范围内（UAA-L19，owner 定为仅 chat）。
  这不阻止先走 Chat Completions 的 magpie 切片；切片验收须写明
  实际验证过的协议路径。非 chat 生成不是待补的未满足项。

### 8. 方向 C 条件的适用

- `cli-zero-tool-proof.md` §7 的方向 C 条件（凭据允许用途、
  接口支持方式、计费归属、服务端工具与会话语义、错误处理、
  数据保留、官方登录与官方 API 原则）仍然保留。下面两张表是
  这些条件在两条路线上的映射。条件本身不因本 spec 或某格写成
  「满足」而自动满足；「满足」只表示该格写明的证据目前成立。
- “原生是地基”约束的是产品完整性（正式产品不能只依赖用户安装
  magpie），不意味着原生订阅必须经本地 CLI 才能访问；
  magpie 最小接入可先验证共同 API 契约，不等待 codex-cli 配方。
- 表只描述，不改行为。`witan models --preset`（含 magpie）与
  `witan auth` 的原生登录仍按现有代码工作。不为任何模型单开
  分支（包括 astra）。判定格只能是「满足」「不满足」或「未知」。
  证据写在表下，不是判定格。查不到代码或公开来源的格子写「未知」。

复核日 2026-11-01。witan 证据是 `dev` `bd1ca17` 的源码。magpie
证据是公开仓库 `yetone/magpie` `79f83798fd4b587c1f916496c60cef97222fc73f`
（2026-11-01）。没有开着的 magpie，也没有真实账号。

<a id="uaa-l17-magpie"></a>

#### 8.1 magpie 网关连接

对象：本地 API 网关 `http://127.0.0.1:3425`，route profile
`openai-chat-v1`。witan 把它当作网关 API，与 API key 登录同类。
witan 不读 magpie 的 `providers.json`、`logins.json`、
`caller-keys.json`、`settings.json`。

| 凭据允许用途 | 接口支持方式 | 计费归属 | 服务端工具与会话语义 | 错误处理 | 数据保留 | 官方登录与官方 API |
| --- | --- | --- | --- | --- | --- | --- |
| 未知 | 满足 | 不满足 | 未知 | 未知 | 未知 | 不满足 |

证据：

- 凭据允许用途：未知。witan 不读取 magpie 的秘密文件，也不检查上游凭据被许可的用途（本文 §7；`src/models/presets.test.ts`「magpie preset does not copy gateway secret files into config or command output」）。本机连接是显式 `mode: none`（`src/models/presets.ts`）。OpenAI 公开的套餐共享要求用户连接的是该应用本身，且不得把套餐做成给其它工具用的通用 API（[Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/)）。magpie 文档描述的是一台本地网关把已登录的订阅供给各个 agent（[reference，Signed-in agents as providers](https://github.com/yetone/magpie/blob/79f83798fd4b587c1f916496c60cef97222fc73f/docs/reference.md)）。同一网关也可以转接普通 API key。witan 在调用前不知道这一次用的是哪一种凭据，没有逐厂商确认。
- 接口支持方式：满足。预设写入 origin `http://127.0.0.1:3425`、wire `chat`、profile `openai-chat-v1`（`src/models/presets.ts`）。该 profile 只有 `POST /v1/chat/completions`（`src/gateway/profiles.ts`）。`GatewayApiProvider` 只向这条路径发送 chat JSON，正文是 `model`、`messages`，以及可选的 `reasoning_effort`（`src/providers/api/gateway.ts`）。magpie 的网关表把 `/v1/chat/completions` 列为 OpenAI chat completions，默认监听 `127.0.0.1:3425`（同上 reference，Connecting anything else）。非 chat 生成不在生产范围（UAA-L19）。magpie 可能把请求翻译成上游的另一种协议；witan 不为这层翻译另开 wire。
- 计费归属：不满足。配额只读 `GET /v1/magpie/quotas?kept=1`，窗口只留下 magpie 给出的 `used`、`resetsAt`、`unit`，以及存在时的 `limit` 与 `balance`。magpie 的 `QuotaWindow` 有这些字段，没有 `remaining`（[subscription_usage.go](https://github.com/yetone/magpie/blob/79f83798fd4b587c1f916496c60cef97222fc73f/internal/provider/subscription_usage.go)）。展示标明 magpie 所报，`pool_state` 保持 `unknown`（`src/providers/api/magpie-quota.ts`）。加载器拒绝 `verified`（UAA-L08）。回执记下 `X-Magpie-Provider` / `X-Magpie-Model`，标为网关所报，不当作归属核验（`src/providers/api/gateway.ts`；magpie reference：每份回复带这两个头）。magpie 会在多个账号之间换路（reference，How magpie picks an account）。模型前缀不是池证据（本文 §7）。
- 服务端工具与会话语义：未知。witan 的 chat 正文没有 `tools`，也不发送 `X-Magpie-Session`（`src/providers/api/gateway.ts`）。本文 §4 写明：witan 没有本地工具执行，不能证明网关或上游没有服务端工具。magpie 文档写了工具调用会随协议翻译、Claude 订阅把调用方工具经 MCP 接进本机 `claude`、以及一次对话可以粘在已经回答过的账号上（reference，Signed-in agents as providers；How magpie picks an account）。无工具的 chat 会不会触发这些行为，没有逐厂商证实。
- 错误处理：未知。witan 把状态码 ≥400 的正文换成固定文本，不回显上游秘密（`src/gateway/forwarder.ts` 的 `normalizeError`；UAA-L12）。HTTP 401 记为 `UPSTREAM_AUTH_REJECTED`，其它 ≥400 记为 `UPSTREAM_ERROR`（`src/providers/api/gateway.ts`）。`finish_reason` 为 length 或 content filter 时不把截断正文当答案（`src/providers/api/stop-reason.ts`）。magpie 会在账号或路由组成员之间再试，后一次答上的请求不计入失败（reference，Requests and failures）。本文 §5 写明一个 witan 请求可以对应多次网关重试，最后一份 usage 未必包含全部消耗。厂商错误码没有逐项对照。
- 数据保留：未知。magpie 的 `GET /v1/magpie/usage` 与 `GET /v1/magpie/usage/requests` 不包含当次说了什么（reference：What was said in a call is not in either）。`lastServedAt` 保留 30 天，写在 `served.json`。隐私脱敏是可选插件。witan 自己把终态 job 留到最多 100 条（`src/mcp/jobs.ts` 的 `MAX_FINISHED_JOBS`），handoff 不按时间自动删除（`docs/architecture/persistence.md`）。经网关送到上游之后，各厂商把内容留多久，没有逐厂商的公开确认。
- 官方登录与官方 API：不满足。这条连接是网关 API：本机 `auth.mode: none`，witan 不持有上游订阅 token（本文 §7，`src/models/presets.ts`）。它不是官方登录。magpie 可以把 Codex、Claude Code 或 Copilot 的登录当作提供方，并写明 ChatGPT 后端只流式、会丢掉它拒绝的参数（reference，Signed-in agents as providers）。OpenAI 写明的套餐推理端点是 `POST https://api.openai.com/v1/responses`，并写明不要指向 ChatGPT 的 `backend-api`（[Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)）。本连接不满足该原则。

<a id="uaa-l17-native"></a>

#### 8.2 原生官方订阅登录

对象：witan 自己的认证存储与转发，不经过 magpie。生产网关上下文只注册了 Codex 刷新器（`src/gateway/context.ts`）。`witan auth` 接受外部交给它的 `codex-auth-json` 或 `witan-oauth-v1`，没有浏览器登录，也没有 device-flow（`src/auth/commands.ts`）。

| 凭据允许用途 | 接口支持方式 | 计费归属 | 服务端工具与会话语义 | 错误处理 | 数据保留 | 官方登录与官方 API |
| --- | --- | --- | --- | --- | --- | --- |
| 不满足 | 不满足 | 不满足 | 未知 | 未知 | 未知 | 不满足 |

证据：

- 凭据允许用途：不满足。已实现的订阅登录是导入 Codex CLI 的 auth 文件，再用该 CLI 的公开 client id 向 `https://auth.openai.com/oauth/token` 刷新（`src/auth/commands.ts`，`src/auth/refreshers/codex.ts`）。导入说明两方同时刷新同一会话会互相作废对方的 refresh token，witan 不能发现所有外部持有者。OpenAI 写明的第三方套餐用法是 Sign in with ChatGPT：请求来自用户自己的运行环境、只服务用户连接的那个应用、不得做成通用 API（[条款](https://openai.com/policies/sign-in-with-chatgpt-terms/)）。witan 没有这条登录。除 Codex 以外没有订阅刷新器。
- 接口支持方式：不满足。生产生成只发 chat（`GatewayApiProvider`；非 chat wire 在工厂拒绝，UAA-L01、UAA-L19）。`openai-chat-v1` 把 `POST /v1/chat/completions` 原样转到连接的 endpoint（`src/gateway/profiles.ts`），endpoint 由配置决定，不是写死的 `api.openai.com`。`codex-responses-v1` 把 `POST /v1/responses` 转到 `/backend-api/codex/responses`，并带 `chatgpt-account-id`；这条 wire 不能用来做生产生成。OpenAI 写明的套餐调用是 `POST https://api.openai.com/v1/responses`，要求 `store: false` 与 `stream: true`，并写明不要指向 `backend-api`（[Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)）。生产 chat 正文没有这两个字段。
- 计费归属：不满足。`pool_state` 只有 `declared` 与 `unknown`，`verified` 被加载器拒绝（UAA-L08）。没有把订阅剩余写成已核验的归属。`chatgpt-account-id` 是凭据里的 account id 注入的身份头（`src/gateway/token-injector.ts`），不是归属证据。`GET /v1/magpie/quotas` 只对 chat 网关连接发出（`src/providers/api/magpie-quota.ts`），不是官方订阅账单。
- 服务端工具与会话语义：未知。生产 chat 正文没有 `tools`，也没有会话 id（`src/providers/api/gateway.ts`）。本文 §4 不证明上游没有服务端工具或持久会话。OpenAI 的 Responses 可以带工具；未设 `store: false` 时该文档要求的「不存储」也不成立。生产路径不发 Responses，因此没有按该文档关闭这两项，也没有别的公开材料证明一条无工具 chat 不会触发服务端工具。
- 错误处理：未知。转发器把错误正文换成固定文本；路由允许且正文可重放时，401 最多再送一次（`src/gateway/forwarder.ts`；`openai-chat-v1` 的 `retryOnAuth401` 为 true）。非 401 的 HTTP 失败收成 `UPSTREAM_ERROR`。截断或内容过滤的 `finish_reason` 不把部分正文当答案（`src/providers/api/stop-reason.ts`）。Codex 刷新把 `invalid_grant` 收成重新登录。能证明请求没有到达 token 服务器的 fetch 失败（连接被拒绝、DNS、主机或网络不可达、连接超时，以及 undici 在 CONNECT 隧道建立前报告的 `Proxy response (…) !== 200 when HTTP Tunneling`）记成暂时失败：凭据保持 ready，refresh token 不动，按 retryAfter 退避后再试。发送之后的超时、断开（含 ECONNRESET）、坏正文、未知 4xx 与 5xx 仍是结果不明（`src/auth/refreshers/codex.ts`；SIWC 与 Gemini OAuth 的 fetch 抛错走同一分类）。这是离线契约（UAA-L13）。活的上游刷新仍是 UAA-L16。OpenAI 写明套餐额度错误可以在 Responses 流已经开始之后以 `response.failed` 到达（同上 Models and inference）。生产 chat 不读这条流。厂商错误语义没有逐项确认。
- 数据保留：未知。witan 的终态 job 最多保留 100 条，handoff 不按时间自动删除（`docs/architecture/persistence.md`；`src/mcp/jobs.ts`）。断点保存连接身份与凭据引用，不保存 token（`src/deliberation/checkpoint.ts`）。OpenAI 要求套餐推理设 `store: false`（同上 Models and inference）。生产 chat 不发这个字段，`codex-responses-v1` 又不是生产生成。厂商侧对这条真实调用的保留期限没有公开确认。
- 官方登录与官方 API：不满足。刷新打到 `https://auth.openai.com/oauth/token`，使用的是 Codex CLI 的公开 client id，不是 witan 自己登记的 Sign in with ChatGPT 客户端（`src/auth/refreshers/codex.ts`）。订阅路由的上游路径是 `/backend-api/codex/responses`，而 OpenAI 写明套餐推理不要指向 `backend-api`，要用 `https://api.openai.com/v1/responses`（同上 Models and inference）。生产生成也不走这条路由。本路径不是该公开原则所写的官方登录加官方 API。`witan auth` 与预设导入仍可用；本格不取消它们。

<a id="uaa-lock-criteria"></a>

## 生产就绪验收（Lock criteria）

本节是 owner 可以批准或驳回的锁定清单。每一行都能被证伪：给出的测试名
当前失败、命令观察不到所写行为，或源码与「已满足」矛盾，该行就不成立。
「已满足」表示该行写明的测试与源码目前成立，不是生产批准。
2026-10-31 对 `dev` `d59370b` 的离线复核是本表的起点；其后关闭的行在「怎么证伪」里写了新的测试。
有任一「未满足」时，本文 `status` 保持 `draft`。

设计正文里的「须」「必须」仍是目标契约。它们不因为 S0–S4 已合并就变成
运行保障。人类可读的限定语（例如「归属未核验」）不能代替机器字段的语义。

| ID | 准则 | 怎么证伪 | 2026-10-31 |
| --- | --- | --- | --- |
| UAA-L01 | `gateway` 只发送 chat。其它 wire 在工厂抛错，不改路由。非 chat 连接上认证不可用时，先把该参与者降为 `no_auth`，不因 wire 抛错拆掉整场。 | `src/providers/api/gateway.test.ts`「factory rejects non-chat wire protocols instead of misrouting them」；`src/gateway-participants.test.ts`「still rejects a gateway participant with no host context, and a non-chat wire with valid auth」 | 已满足 |
| UAA-L02 | 认证缺失、`unknown`、凭证不存在或读不了：只降级该参与者（`no_auth`），不打上游。其它参与者能补席时 v1 按既有 quorum 继续；不能补席时失败。v2 整场 blocked，不改成排除后继续。resume 在任何调用前拒绝（`ResumeRefusedError`），断点保留。 | `src/gateway-participants.test.ts`：「reports no_auth for missing, unknown, and undeclared auth without throwing」「continues the run when a sibling can fill the seats, and fails closed when none can」「refuses resume before any call when the frozen gateway credential is gone」「treats an unreadable credential file as no_auth and keeps resume refused」 | 已满足 |
| UAA-L03 | 四态 auth：只有显式 `mode: none` 是无认证。没有 `auth_ref`、`mode: unknown`、缺引用、scheme 不受支持、profile 未知或 wire 与 profile 不符，都不可准入。解析结果只带引用，不带上游 token。 | `src/connections/auth-resolver.test.ts`；`src/connections/admission.test.ts` | 已满足 |
| UAA-L04 | 回执展示不把缺失填成请求名，也不把一致说成已证实。`reportedModel` 为 null 时展示「回执未报」，且不写回该字段；用量未知不渲染成 0；两名都在且不同才标「不一致」；两名相同不出现「已证实」「无 fallback」「换模型」「上游已报」。 | `src/deliberation/receipt-v1.test.ts`：「formats receipts with mismatch flags and never renders unknown as zero」「does not treat a matching reported model as proof of no fallback」 | 已满足 |
| UAA-L05 | 来源标注要分开三种情形，且不把它们收成一个互斥枚举：回执字段缺失（「回执未报」）、来源元数据证明上游没报（「上游未报」）、网关可能把请求名写进 `model` 因而上游是否报告为未知。 | `formatReceipt`（`src/deliberation/output.ts`）用三个独立事实：`reportedModel === null` 为「回执未报」，`upstreamReported === false` 为「上游未报」（可与「回执未报」同时出现），`source === gateway` 且没有该元数据为「上游是否报告未知」。`upstreamReported === true` 不写「上游已报」。chat JSON 的布尔字段 `upstream_reported` 由 `GatewayApiProvider` 与 `OpenAICompatibleProvider` 抄到回执；非布尔值不是证明。测试：`src/deliberation/receipt-v1.test.ts`「keeps 回执未报, 上游未报, and 上游是否报告未知 as separate labels」；`src/providers/api/gateway.test.ts`「copies upstream_reported and leaves it unset when the body has no boolean」。 | 已满足 |
| UAA-L06 | 回执 `source` 由传输判定，配置 `receipt_source` 不能改写它。`gateway` transport 恒为 `gateway`。`openai-compatible` 仅在没有自定义 `base_url` 且没有 `OPENAI_BASE_URL` 时为 `direct`，否则为 `unknown`。加载器仍接受该字段，以免旧配置无法加载；它不进入回执。 | `src/providers/factory.ts` 不再把 `receipt_source` 传给 provider。`src/providers/api/gateway.ts` 的 `source` 写死 `gateway`。`src/providers/api/openai-compatible.ts` 的 `resolvedReceiptSource` 只看端点。测试：`src/providers/api/gateway.test.ts`「factory gateway participant reports receipt source gateway」；`src/providers/api/receipt-openai.test.ts`「factory ignores receipt_source on a custom base URL」与「factory ignores receipt_source on the default endpoint」。magpie 预设仍不写该字段（UAA-L11）。 | 已满足 |
| UAA-L07 | 人类池展示只渲染加载器接受的池状态：`declared` 为「池已声明」，`unknown` 为「池未知」。其它状态词（包括历史字符串 `verified`）不得渲染成「已证实」或「归属已核验」。剩余缺失为「剩余未知」，不为 0、也不为无限；剩余 0 显示 0；`max_concurrency` 标明未强制。 | `src/deliberation/pool-output.test.ts`：完整观测用 `declared`；「does not render a legacy verified token as 已证实」。展示路径在证据绑定落地前只看到 `declared` / `unknown`。 | 已满足 |
| UAA-L08 | 机器可读的 `pool_state: verified` 不得表示归属已核验。证据绑定（来源、连接与路由版本、单次还是固定路由、撤销规则）落地之前，加载器不得接受 `verified`，或该值必须改成不会被读成「已证实」的名字。 | `src/config/quota.test.ts`「rejects pool_state verified until evidence binding lands (UAA-L08)」：`validateConfig` 拒绝 `verified`，错误指向 UAA-L08 与 evidence binding；`declared` 与 `unknown` 仍可加载。`QuotaLedger.acquire` 同样拒绝，不把该词写入账本（`src/deliberation/scheduler-pool.test.ts`）。`src/mcp/quota-pools.test.ts`「does not project pool_state verified (UAA-L08)」：准备阶段就失败，`quota_pools` 不出现；历史记录里的 `verified` 投影为 `declared`。没有证据对象，也没有撤销实现。若加载器再次接受 `verified`，或投影把该词原样发出，本行不成立。 | 已满足 |
| UAA-L09 | `remaining` 与 `max_concurrency` 不拦截调用。调用门闩只有 rpm/rpd 和运行预算。剩余未知不是无限；剩余 0 仍是一次观测，不是耗尽停机。 | `src/deliberation/scheduler-pool.test.ts`「does not gate calls on remaining or max_concurrency」。`QuotaLedger.acquire` 的等待循环只看 rpm/rpd 与冷却。 | 已满足。这是当前契约，不是「订阅余额耗尽会停」 |
| UAA-L10 | S2 曾把 magpie 预设写成 `openai-compatible`、占位 key `local`、且不创建 `connections`。该预设契约已由 UAA-L11 接替。旧的 openai-compatible magpie 配置仍能加载，加载器不把它改写成 gateway。 | `src/models/presets.test.ts`「legacy openai-compatible magpie config still loads」。若加载器拒绝这种旧条目，或当前预设又写回占位 `api_key: local` 而不写 `connections`，本行不成立。 | 已由 UAA-L11 接替 |
| UAA-L11 | magpie 与原生登录在 provider 层使用同一种连接：`connection` + 四态 `auth_ref`。本机 loopback 是显式 `mode: none`；其它地址是 `mode: unknown`，直到用户用既有 `witan auth add-api-key` 加上 bearer 引用。参与者是 `transport: gateway`，只聊天。预设不写占位 `api_key`，不读 magpie 的配置文件。这不是生产批准。 | 预设不写 `connections` 则失败：`src/models/presets.test.ts`「preset magpie writes connections and a four-state auth_ref」。秘密文件不进配置或命令输出：同文件「magpie preset does not copy gateway secret files into config or command output」。保存出的参与者是 gateway 且 astra 无特殊字段：`src/models/models.test.ts`「saves magpie models as gateway participants on the preset connection」。发现打 `GET /v1/models` 且 `openai-chat-v1` 仍只有 chat 路由：同文件「gateway discovery lists GET /v1/models and leaves the chat route profile unchanged」。配额窗口与 `pool_state: unknown`：`src/providers/api/magpie-quota.test.ts`「magpie quota report shows reported windows and pool_state unknown」。回执头且聊天不请求配额：`src/providers/api/gateway.test.ts`「chat receipt copies X-Magpie-Provider and X-Magpie-Model without calling quotas」。 | 已满足。不是生产批准，也不是 UAA-L16 的真实网关试点 |
| UAA-L12 | Host 转发边界：调用方的 `Authorization`、`x-api-key`、`Proxy-Authorization`、`Host` 与 Connection 命名头被丢掉；错误正文是固定文本，不回显上游秘密。 | `src/gateway/headers.test.ts`；`src/gateway/forwarder.test.ts`「maps the path, overwrites caller identity and filters response secrets」「normalizes error bodies to fixed text」。本地 mock。 | 已满足（转发边界）。模型能否从磁盘读到凭据不在这些测试里，见 UAA-L16 |
| UAA-L13 | 认证生命周期的离线契约：过期才刷新、并发刷新只打一次、结果不明或被拒绝的刷新不复用旧 token、未到达 token 服务器的连接失败只退避并保留 refresh token、重启后沿用已持久的 token、崩溃中的刷新意图不能复用、调用取消不等同于丢掉已成功的持久化、注销后不可用。 | `src/auth/token-manager.test.ts`、`src/auth/restart.test.ts`、`src/auth/commands.test.ts`、`src/auth/siwc.test.ts`（连接被拒绝保持 ready，ECONNRESET 仍是 reauth-required）。存储是替身或临时目录，不是活的 OAuth。 | 已满足（离线）。活的上游刷新见 UAA-L16 |
| UAA-L14 | v1 的 CLI 与 MCP 都能看到回执；两边都能看到池观测。doctor、deliberate、tune、MCP 在配置含 `connections` 时使用同一套 gateway context。 | CLI v1 打印见 `src/cli.ts` 的 `formatReceipt` / `formatPoolObservation`。MCP：`src/mcp/quota-pools.test.ts`，v1 `receipts` 来自 `collectV1Receipts`。gateway context：`src/gateway-participants.test.ts`「reports an explicit no-auth gateway as available and a missing credential as no_auth」「tunes a usable gateway participant and records a missing credential as blocked, not an error」 | 已满足（v1） |
| UAA-L15 | v2 与 v1 对回执的可见性对齐：v2 CLI 打印回执与池，且 MCP v2 外层有与账本一致的回执投影。 | `deliberateV2` 把 `meteredCall` 的 `usage` 放上结果（`src/consensus/protocol.ts` 的 `baseFields`）。CLI `runDeliberateV2`（`src/cli.ts`）用 `formatLedgerReceipt` 打印，并用与 v1 相同的 `printQuotaPools`。MCP `jobToResult` 的外层 `receipts` 是 `collectV2Receipts(v2.usage)`（`src/deliberation/output.ts`、`src/mcp/jobs.ts`）。测试：`src/consensus/v2-receipt-projection.test.ts`；`src/cli.v2-receipts.test.ts`「prints receipts and pools, and the JSON usage is the projected ledger」。 | 已满足 |
| UAA-L16 | 至少一条真实聊天路径打到本机 magpie 或记录在案的上游，断言回执字段、失败时不把截断正文当答案、认证失败不泄漏秘密。S5 的规模、轮次、额度上限和 astra 点名必须先由 owner 写下。mock 与替身存储不能代替这一行。 | 仓库没有 magpie 进程测试。`validation/` 没有这份统一 API 试点记录。CI 的 `verify` 只跑离线测试。 | 未满足 |
| UAA-L17 | 方向 C 映射表齐全。magpie 与原生订阅各一张，列：凭据允许用途、接口支持方式、计费归属、服务端工具与会话语义、错误处理、数据保留、官方登录与官方 API。每格只能是满足 / 不满足 / 未知。未知不得写成满足。 | 本文 §8.1、§8.2 各有一张判定表，列就是这七项，判定格只有这三个词。表下的证据不是判定格。缺一张表、少一列、判定格写成这三个词以外的字，或把未知写成满足，本行不成立。某一格为「满足」只表示该格证据目前成立，不是生产批准，也不表示方向 C 的全部条件已经满足。 | 已满足。不是生产批准。未知没有写成满足 |
| UAA-L18 | 连接对象带齐 endpoint、wire、auth_ref、quota_pool、capability、visibility。`restricted_read` 里的代理字段与沙箱目录拆开，旧配置有读取测试。 | `src/config/uaa-l18.test.ts`：「legacy mixed restricted_read splits proxy from sandbox dirs (UAA-L18)」把 `proxy_url` 收进连接、目录留在 `restricted_read`；「legacy participant quota still loads and is not moved onto a connection (UAA-L18)」；「legacy openai-compatible magpie config still loads under validateConfig (UAA-L18)」（预设侧同名检查见 `src/models/presets.test.ts`「legacy openai-compatible magpie config still loads」）；「a legacy connection gains capability and visibility and keeps an absent quota_pool (UAA-L18)」；「magpie preset connection carries quota_pool unknown, chat capability, and gateway visibility (UAA-L18)」。`quota_pool.pool_state: verified` 与非 chat 的 `capability.generation` 被拒绝。旧断点里带 `proxy_url` 的 `restricted_read` 仍能读：`src/deliberation/checkpoint.test.ts`「reads a legacy restricted_read that still contains proxy_url (UAA-L18)」。`pool_state` 仍只有 `declared` / `unknown`。这不是生产批准。若连接不再带这些字段，或混写的 `restricted_read` 无法加载，本行不成立。 | 已满足。不是生产批准，也不是证据绑定 |
| UAA-L19 | 生产生成范围是 chat。responses、anthropic、gemini 生成路径不在范围内。路由表存在不等于这些协议会生成。本条是范围决定，不是四条生成路径已实现。 | owner（RicLumen）于 2026-10-31 决定非 chat 生成超出生产范围。本文「非目标」写明仅 chat。`GatewayApiProvider` 仍只发 chat；非 chat wire 仍在工厂拒绝（UAA-L01）。没有「三条路径可用」的测试，也不该有。若本行或非目标把非 chat 写回生产范围，或把「范围外」写成已实现，本行不成立。 | 范围外 |
| UAA-L20 | 上表仍有「未满足」时，本文、ROADMAP、README 与架构组件页都写 draft，并指向本节，不另写「生产接入已就绪」。 | 本文 front matter `status: draft`。ROADMAP「统一 API 接入」节链接到本节。 | 已满足。这是过程条件；它不关闭其它行 |

已关闭（证据见各行；本文仍是 draft）：UAA-L05、UAA-L06、UAA-L08、UAA-L11、UAA-L15、UAA-L17、UAA-L18 已满足。UAA-L08 的满足是加载器拒绝 `verified`，不是证据绑定已经落地。UAA-L11 是连接形态汇合，不是生产批准。UAA-L17 是 §8 的两张方向 C 映射表已经写上，不是生产批准，也不表示表里每一格都是满足。UAA-L18 是连接字段与 `restricted_read` 拆分，不是生产批准，也不是证据绑定。UAA-L19 经 owner 决定改为范围外，生产生成仅 chat，不是四协议已实现。

后续 PR（本变更不实现）：

1. UAA-L16：S5。开始前 owner 写下规模、轮次、额度上限和 astra 点名。

CLI 没有 `witan resume` 是断点工作的既有限制（ROADMAP 第 4 项），不单列为本清单的失败行。用 CLI 跑 gateway 的人不能在本机续跑；续跑走 MCP `resume_deliberation`。

## 设计验收（锁定之后仍须成立的契约）

下面是目标契约，不是当前完成证明。当前证据以上面的锁定清单为准。

- 连接模型字段完整：endpoint、wire 协议、auth_ref、quota_pool
  （声明/证实状态）、capability、visibility；旧 `restricted_read`
  配置有迁移路径与旧记录读取。
- receipt 字段与标注齐全：requested / reported 两栏、不一致提示、
  按 §5 分别标注回执字段缺失与上游报告来源状态（覆盖回执未报、
  上游未报及上游是否报告未知的情形，不将这些标签定义为互斥枚举）、
  usage 分项与口径、未知不填零。
- quota 语义：计费类型区分、池身份声明/证实、窗口/reset、
  观测来源与时间；未知剩余额度展示为未知。
- API 与 CLI 的信任边界书面明确；方向 C 条件映射表齐全。
- 测试：单元（连接解析、receipt 映射、quota 扩展、迁移）+
  集成（真实网关/上游探针走实际协议路径；mock 覆盖不可验证路径）。
  测试类型须过 `tsc -p tsconfig.tests.json --noEmit`。

## 待用户定

- 本 spec 的锁定。按「生产就绪验收」逐条确认；UAA-L16 仍未满足，故保持 draft。UAA-L08 已满足（加载器拒绝 `verified`，不是证据绑定已落地）。UAA-L11 已满足（连接形态，不是生产批准）。UAA-L17 已满足（§8 的两张方向 C 映射表，不是生产批准，未知没有写成满足）。UAA-L18 已满足（连接字段与 restricted_read 拆分，不是生产批准，也不是证据绑定）。UAA-L19 已改为范围外（仅 chat），不计入未满足，也不表示非 chat 生成已实现。
- S5 试点规模、轮次与额度上限（astra 点名必须由用户确定）。未写下之前 UAA-L16 不能开始。
- 准入裁决：claude-code 保持候选，还是以残留项具名的方式做有限准入
  （本 spec 建议保持候选、组合未准入）。
- 网络隔离口径（`--share-net` + 代理路由 vs netns）。
- agy 方向：2026-11-02 owner 决定改为 witan 内原生官方登录，magpie 保留为可选网关。HTTP 契约与未决项见 [native-official-login](native-official-login.md)。该草案是 draft，不改 UAA-L19 的当前代码锁。
