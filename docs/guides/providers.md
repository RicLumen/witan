---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b
---

# Provider 支持与预检边界

以下以当前 [factory](../../src/providers/factory.ts)、[配置校验](../../src/config/loader.ts)及各 transport 源码为准。依赖包或类型注释提到某协议，不等于 runtime 已实现。

| transport | 当前实现 | 审议准入与端点约束 |
| --- | --- | --- |
| `openai-compatible` | [OpenAI chat-completions API](../../src/providers/api/openai-compatible.ts)，API key、model、可选 base_url | 声明 `disabled`；不发 tools；端点必须实际实现兼容请求/响应，原生 Anthropic messages API 不能直接混用 |
| `gemini-api` | [Gemini 官方 SDK](../../src/providers/api/gemini.ts)，API key、model | 声明 `disabled`；明确拒绝自定义 base_url；自定义兼容网关应使用相应协议的 transport |
| `mock` | [确定性替身](../../src/providers/mock.ts)，无网络 | 声明 `disabled`；普通固定回复不保证满足协议 JSON schema |
| `codex-cli` | [CLI 适配器](../../src/providers/cli/codex.ts)，可复用 CLI 登录 | 声明 `sandboxed`，不满足零工具准入；CLI 预检可用不代表可参加 v1/v2 审议 |
| `claude-code` | [CLI 适配器](../../src/providers/cli/claude-code.ts)，CLI 自行管理认证 | 继承保守工具声明，不能证明完整隔离，审议拒绝；不承诺任意 CLI 版本均接受全部参数 |
| `anthropic-api` | 未实现；配置校验/工厂明确拒绝 | 仓库不依赖 Anthropic SDK；不能从依赖推断此 transport 可用 |
| `gemini-cli` | 未支持；配置校验/工厂明确拒绝 | 使用已实现的 `gemini-api` 或兼容协议路径 |

`openai-compatible` 的兼容性是协议前提，不是对任意厂商 endpoint 的承诺。用户负责选择实际可达、授权且协议相符的端点和模型。

## 预检实际证明什么

`doctor` 仅做可用性预检，不是零工具审议准入或生成测试：

- OpenAI-compatible：空 key 返回 `no_auth`；`/models` 是软探测，401 视为认证失败，403/404/405 仅表示枚举不可用，允许保留“聊天未验证”的状态。429 标记额度不可用。模型枚举成功也不证明所配 model 可生成。
- Gemini：调用 models-list，不通过生成式 ping 消耗生成配额；返回 key/model 列表范围的信息，生成额度仍未验证。
- CLI：`--version` 只证明进程能启动并报告版本，未证明登录、订阅档位、余额或生成能力。
- mock：只证明本地替身可用。

v1 在预检前拒绝非 `disabled` Provider；v2 先解析可用性再检查工具声明，可能运行 CLI 的版本预检，但不允许其进入模型生成。不要宣称两条路径的检查顺序相同。

预检后的生成仍可能 401/429、超时或返回非法结构；应依据协议结果及阶段错误处理。SDK 内部隐藏重试在 OpenAI-compatible 中已关闭，走调度器时由 Witan 记录实际尝试；直接 CLI v2 的配额路径差异见[配置指南](configuration.md)。

生成完成原因：`openai-compatible` 与 `gateway` 读取 chat completion 的 `finish_reason`，`gemini-api` 读取候选的 `finishReason`（没有候选时，prompt 级 `blockReason` 视为内容过滤）。token 上限（`length`、`max_tokens` / `MAX_TOKENS`）或内容过滤（`content_filter`、`SAFETY`、`RECITATION`、`LANGUAGE`、`BLOCKLIST`、`PROHIBITED_CONTENT`、`SPII`、`IMAGE_SAFETY`）抛出 `IncompleteGenerationError`，截断文本不作为该参与者的完整回答；该次调用沿用既有失败降级（v1 记 `ok: false`，v2 记缺席），不新增协议状态。字段缺失不推断为截断。`anthropic-api` 未实现，没有 `stop_reason` 可读。`codex-cli` 的 JSONL 与 `claude-code` 的 `--print` 输出不含等价字段，因此不处理。

已执行的 SDK/取消与 CLI 替身测试见[测试指南](../development/testing.md)，真实账户端到端能力以单独验证记录为准。
