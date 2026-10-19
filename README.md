# Witan

> Witan（古英语：贤人会议）—— 诸模型共议，一人决断执行。
> A general-purpose multi-model agent: many models deliberate, one executes.

文档入口：[文档导航](docs/README.md) · [v2 协议规范](docs/protocols/consensus-v2.md) · [历史评审](docs/reviews/README.md) · [验证记录](validation/README.md)。

## 定位

通用工具，不是为某个模型、某个领域定制的。

用户习惯把同一个问题分别问多个 AI 再自己综合判断。Witan 把这个流程产品化：
**多模型 deliberation（商量、质疑、验证）→ 指定决策者拍板 → 单一执行者动手**，
形成「提问 → 设计 → 执行 → 诊断」的完整闭环。

## 核心原则

1. **模型无关（model-agnostic）**：共议者、决策者、执行者、核验者都是**可配置的角色**，
   不绑定任何具体模型。当前用 GPT 当决策+执行、Gemini 当质疑者，
   纯粹是订阅现状下的默认配置，不是产品约束。换一组模型，照样跑。
2. **Provider 双模式 + 可用性声明**：subscription（复用 CLI 官方登录：Codex / Claude Code / …）
   与 API（含免费层）并存，核心链路不依赖付费 API。
   每个 provider 必须声明自己的可用性（认证方式、当前是否可用、配额水位），
   不能假设它永远在线。
3. **协议中立，endpoint 选择是用户的责任**：witan 只说标准协议（OpenAI-compatible /
   Anthropic / Gemini），官方 API、官方订阅登录、中转站 API、任何模型的 API，理论上都能接——
   就像 Claude Code 可配 base_url 一样。witan 不审查用户的 endpoint，只保证协议层的通用与合规。
   （注：网页反代类方案如 gemini-web2api 有账号风险，已单独告知用户，witan 不内置、不推荐。）
4. **优雅降级**：某个模型没额度/没订阅时，N-1 个模型继续商量，不整个罢工；
   订阅变化（如日后买了 Claude Pro）只需改配置即可启用，零代码改动。
5. **配额感知调度**：免费层 RPM/日限额很薄，辩论协议的请求节奏必须按配额排，
   带预算与退避，不被 429 打断。
6. **环境抽象**：可直达环境（shell / 文件 / API）执行者直接动手；
   不可直达环境（用户本地软件、实体实验等）走 human-in-the-loop 结构化交接。
7. **诚实**：明确区分已验证能力与假设；诊断阶段遵循"最便宜的判别步骤优先"。

## Slice 1：deliberation 内核（2026-10-18 落地，已过 GPT review + 22 个回归测试）

```
witan deliberate "话题" [-r 轮数] [-o 结果.json] [--report 报告.md]
witan doctor                      # 预检所有 provider（诚实标注检查范围）
witan init                        # 生成 ~/.witan/config.yaml 起始配置
```

协议：首轮盲答 → N 轮交叉质疑 → 总结 → 核验 → 决策。每轮请求从白名单材料
（话题 + 上一轮其他人观点）全新构造，不携带历史；交叉质疑标签每轮每人重新随机映射。

可信输出链：总结只提候选行动 → 核验给结构化通过/失败 → 决策输出最终批准清单。
`result.actionItems` 仅在输出链解析合法时交接决策批准的清单；任一阶段结构不合法时保留原文、
返回 partial 并清空交接清单。总结和决策必须有非空 conclusion，所有行动字段必须完整。

降级语义：`completed` / `partial` / `blocked` 三态 + 分阶段状态；verifier 缺席则核验
标记为 skipped（不伪造通过），summarizer 缺席由 decider 兼任（标记 fallback），
decider 缺席则在零花费前结构化阻塞。

安全边界：研讨预检仅接纳 `toolPolicy: disabled` 的无工具 transport。Codex / Claude CLI
仍无法证明完整的工具和会话隔离，因此在研讨中明确拒绝，且不会启动预检或生成进程；请改用
`openai-compatible` / `gemini-api`。空目录和只读沙箱不能代替零工具边界。
CLI 的附加参数依据 [Codex CLI reference](https://developers.openai.com/codex/cli/reference/)
及 [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)，不将这些参数视为隔离保证。

配额按实际生成请求尝试计数（包括失败尝试和 Witan 重试），SDK 自带重试已关闭；
`callsMade` 与单场预算采用同一口径，模型枚举预检不计为生成。相同账户的多个 participant
必须设置相同的 `quota_group`，以跨别名、跨 MCP job 共用 RPM、RPD 和服务端冷却账本，例如：

```yaml
participants:
  account-fast:
    transport: openai-compatible
    model: YOUR_FAST_MODEL
    api_key: ${SHARED_API_KEY}
    quota_group: shared-account
    quota: { rpm: 10, rpd: 100 }
  account-deep:
    transport: openai-compatible
    model: YOUR_DEEP_MODEL
    api_key: ${SHARED_API_KEY}
    quota_group: shared-account
    quota: { rpm: 10, rpd: 100 }
```

## Slice 2：MCP server（2026-10-18 落地，已过 GPT review + 33 个回归测试）

```
witan mcp [-c config]                    # stdio MCP server
codex mcp add witan -- node dist/cli.js mcp -c ~/.witan/config.yaml
```

两个工具：`deliberate`（异步返回 job_id） / `deliberation_status`（轮询固定结构结果）。
参数：question / context / constraints / candidates / effort(quick|standard|deep) /
max_duration_ms（服务端预算，非传输超时；超时后 job 标记 timeout 但后台继续跑，
之后可轮询到真实结果）。

已验证：Codex 做 host 可发现工具、调用 deliberate、轮询到结构化结果；
job 生命周期（只清终态任务）、跨 job 配额账本、优雅关闭、参数严格校验、
JSON-RPC 报文校验，全部有回归测试。

MCP stdin EOF、SIGINT、SIGTERM 会取消业务 job、拒绝新任务，等待全部受管进程树
（包括 `--version` 预检）退出并释放 provider 自建目录；不会在关闭后继续启动后处理阶段。

## 现状

- 架构方案：`~/workspace/architecture-plan.md`（gpt-6.1-sol max 制定，2026-10-18 已按"模型无关"原则修订角色章节，并将项目名更新为 witan）
- 原型验证（已完成，代码在 `~/workspace/magpie-debate/`，仅作参考，不直接复用包名）：
  - 双模型辩论协议有效（首轮盲答 → 交叉质疑 → 收敛 → summarizer → verifier）
  - Codex CLI 登录复用打通；Gemini 走 AI Studio 免费 key 打通
- 待办：按架构方案搭 MVP 骨架；MCP-first + 轻量 TUI

## 命名

- **witan**（命令名、包名、仓库名；中文名不需要）
