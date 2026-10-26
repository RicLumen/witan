---
type: spec
status: draft
owner: RicLumen
last_verified_at: 2026-10-26
applies_to: main
---

# Spec：统一 API 接入（Unified API Access）

> 本 spec 锁定 2026-10-26 讨论形成的 provider 层原则：
> **订阅与真 API 一律以 API 形态进入 witan**，provider 层只对连接编程。
> 它不推翻 `cli-zero-tool-proof.md` 的 CLI 受限读政策，而是给 API transport
> 参与者补上缺失的契约，并把旧政策中三处过宽的表述收窄（见 §6）。
> 本 spec 仍为草案，锁定须由 owner 确认；锁定前不得据此宣称
> magpie 预设或原生订阅路线已可生产接入。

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

## 定义

### 连接（Connection）

连接是 provider 层唯一看到的接入单位，由 `connection_ref` 引用：

- `endpoint`：网关或上游地址（如 magpie 的 `127.0.0.1:3425`）。
- `wire_protocol`：Chat / Responses / Anthropic / Gemini 兼容中的一种；
  “OpenAI 兼容”不自动代表支持 Responses，须按真实协议定义能力。
- `auth_ref`：认证引用（非秘密本身）。可以是 API key 引用、OAuth 会话
  引用或网关连接声明；秘密本身只存在于认证存储或网关/代理侧。
- `quota_pool`：声明的池身份 + 证实状态（已声明 / 已证实 / 未知）。
  声明不等于证实；没有路由约束或账号证据时，实际归属为未知。
- `capability`：模型、原生 reasoning 档位、工具能力（API transport
  为无工具构造通过，见下）。
- `visibility`：回执可见性，`direct`（直连上游）或 `gateway`（经网关回执）。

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

语义规则（§4 展开）：不一致标出但不推断为 fallback；
一致不证明没有 fallback；上游不报模型时回落请求名并标注“未报”。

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

- 现状耦合点：`ParticipantConfig.restricted_read` 同时含
  `proxy_url` / `proxy_env_var`（认证）与 `home_dir` / `cover_dirs` /
  `keep_dirs`（沙箱）；factory 原样传入；`restrictedReadBinding()`
  把代理地址、环境变量名与二进制、参数、目录配置一起散列；
  `buildSandboxEnv()` 默认理解 Anthropic 环境变量。
- 迁移：`proxy_url` / `proxy_env_var` 归入连接引用；
  `home_dir` / `cover_dirs` / `keep_dirs` 归入 CLI 配方；
  绑定拆为配方身份、认证隔离契约、组合绑定三部分，并补入
  wrapper / 配方版本或内容标识（当前散列未显式包含 wrapper 实现版本，
  仅 wrapper 变化是否使旧证据失效**未证实**，迁移时须定规则）。
- `wrapper.ts` 不再内置 Anthropic 默认值；`extraEnv` 收紧，
  禁止覆盖 `HOME` 等关键字段（当前 claude-code 调用未传 `extraEnv`，
  不能据此断言已泄漏，但通用化时不能只靠注释保证安全）。

### 3. 认证代理通用化

- 从 `admission/proxy.ts` 抽出通用认证/网关模块；保留精确路径白名单、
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
- 上游不报模型时，回落请求名并标注“回执未报模型”。
- 一个 witan 请求可能对应多个网关重试，最后一份 usage 未必包含
  全部消耗；账本覆盖的是 witan 可见尝试及网关返回值，不得冒充已计量。
- 旧记录迁移：`persistence/stores.ts`、`deliberation/checkpoint.ts`
  扩展配额快照、usage 校验与冻结投影，提供旧记录读取路径。

### 6. 三处过强表述的纠正（本 spec 为准）

- **全局沙箱**：收窄为“仅本地 CLI”。旧文档中“每次调用都有进程沙箱”
  一类的表述，在 API 路线下不成立，以 §4 为准。
- **回执模型即真实服务身份**：不成立。以 `reportedModel` 为准；
  fallback 事实与账号归属不在 API 回执内，只在网关自身 trace/usage
  记录里，事后对账才可见。
- **同前缀即同池**：仅在固定同一账号路由时成立。没有路由约束或
  账号证据时，实际归属未证实；不得从模型前缀擅自确认账号池。
- 其余旧原则不变：代理路由不等于网络隔离；认证试验成功不等于
  CLI 准入；API 化不推翻 slice 1（保留其安全边界与恢复语义，
  抽离通用认证，CLI 配方转为可选接入能力，不再是所有订阅接入的必经路径）。

### 7. magpie 导入预设规则

- 只导入非秘密连接与模型配置：网关地址、模型列表、wire 协议、
  网关认证方式（显式声明，不得用假 key 掩盖缺失认证）。
- 凭据不迁移：magpie 网关继续持有与刷新其订阅 token；
  witan 只对网关说话，不碰 token。
- 导入不推断账号池：模型前缀（如 `codex/`）只作名字映射，
  不作池归属证据；池身份须另有路由约束或账号证据，否则为未知。
- 前提：网关进程开着；网关挂了，走它的参与者一起不可用
  （可用性问题，不是并发问题）。
- 协议缺口提醒：`GeminiApiProvider` 拒绝自定义 `baseURL`；
  `anthropic-api` 在 loader 不被接受、factory 也未实现；
  “三种兼容协议均可用”尚未实现，但不阻止先走 Chat Completions
  的 magpie 切片；切片验收须写明实际验证过的协议路径。

### 8. 方向 C 条件的适用

- `cli-zero-tool-proof.md` §7 的方向 C 条件（凭据允许用途、
  接口支持方式、计费归属、服务端工具与会话语义、错误处理、
  数据保留、官方登录与官方 API 原则）仍然保留，条件本身不因
  本 spec 自动满足；magpie 路线与原生订阅路线须在各自切片中
  逐项映射满足情况。
- “原生是地基”约束的是产品完整性（正式产品不能只依赖用户安装
  magpie），不意味着原生订阅必须经本地 CLI 才能访问；
  magpie 最小接入可先验证共同 API 契约，不等待 codex-cli 配方。

## 验收标准

- 连接模型字段完整：endpoint、wire 协议、auth_ref、quota_pool
  （声明/证实状态）、capability、visibility；旧 `restricted_read`
  配置有迁移路径与旧记录读取。
- receipt 字段与标注齐全：requested / reported 两栏、不一致提示、
  “回执未报模型”标注、usage 分项与口径、未知不填零。
- quota 语义：计费类型区分、池身份声明/证实、窗口/reset、
  观测来源与时间；未知剩余额度展示为未知。
- API 与 CLI 的信任边界书面明确；方向 C 条件映射表齐全。
- 测试：单元（连接解析、receipt 映射、quota 扩展、迁移）+
  集成（真实网关/上游探针走实际协议路径；mock 覆盖不可验证路径）。
  测试类型须过 `tsc -p tsconfig.tests.json --noEmit`。

## 待用户定

- 本 spec 的锁定（锁定前不得据此宣称生产接入已就绪）。
- S5 试点规模、轮次与额度上限（astra 点名必须由用户确定）。
- 准入裁决：claude-code 保持候选，还是以残留项具名的方式做有限准入
  （本 spec 建议保持候选、组合未准入）。
- 网络隔离口径（`--share-net` + 代理路由 vs netns）。
- agy 方向：自有代理继续，还是 magpie 网关路线。
