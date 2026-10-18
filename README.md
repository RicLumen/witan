# Witan

> Witan（古英语：贤人会议）—— 诸模型共议，一人决断执行。
> A general-purpose multi-model agent: many models deliberate, one executes.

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
3. **"App 能免费用" ≠ "工具能调用"**：**只做官方登录与官方 API 接入，绝不碰逆向/爬虫等灰色手段（用户 2026-10-18 明确决策：只求绝对合规）。**
   合法的程序化路径只有两条——免费 API 层（如 Gemini AI Studio，flash 系列已验证可用；pro 系列免费层额度为 0），
   或厂商允许该档位登录的 CLI（如 Codex CLI 允许 Plus；Claude Code 要求 Pro 起，
   免费版 Claude 的 Sonnet 用量锁在网页/App 内，无合法程序化路径）。
   没有合法路径的模型就标为不可用，不走灰色手段。
4. **优雅降级**：某个模型没额度/没订阅时，N-1 个模型继续商量，不整个罢工；
   订阅变化（如日后买了 Claude Pro）只需改配置即可启用，零代码改动。
5. **配额感知调度**：免费层 RPM/日限额很薄，辩论协议的请求节奏必须按配额排，
   带预算与退避，不被 429 打断。
6. **环境抽象**：可直达环境（shell / 文件 / API）执行者直接动手；
   不可直达环境（用户本地软件、实体实验等）走 human-in-the-loop 结构化交接。
7. **诚实**：明确区分已验证能力与假设；诊断阶段遵循"最便宜的判别步骤优先"。

## 现状

- 架构方案：`~/workspace/architecture-plan.md`（gpt-6.1-sol max 制定，待按"模型无关"原则修订角色章节）
- 原型验证（已完成，代码在 `~/workspace/magpie-debate/`，仅作参考，不直接复用包名）：
  - 双模型辩论协议有效（首轮盲答 → 交叉质疑 → 收敛 → summarizer → verifier）
  - Codex CLI 登录复用打通；Gemini 走 AI Studio 免费 key 打通
- 待办：按架构方案搭 MVP 骨架；MCP-first + 轻量 TUI

## 命名

- **witan**（命令名、包名、仓库名；中文名不需要）
