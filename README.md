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
2. **Provider 双模式**：subscription（复用 CLI 官方登录：Codex / Claude Code / Gemini CLI…）
   与 API（含免费层）并存，核心链路不依赖付费 API。
3. **环境抽象**：可直达环境（shell / 文件 / API）执行者直接动手；
   不可直达环境（用户本地软件、实体实验等）走 human-in-the-loop 结构化交接。
4. **诚实**：明确区分已验证能力与假设；诊断阶段遵循"最便宜的判别步骤优先"。

## 现状

- 架构方案：`~/workspace/architecture-plan.md`（gpt-6.1-sol max 制定，待按"模型无关"原则修订角色章节）
- 原型验证（已完成，代码在 `~/workspace/magpie-debate/`，仅作参考，不直接复用包名）：
  - 双模型辩论协议有效（首轮盲答 → 交叉质疑 → 收敛 → summarizer → verifier）
  - Codex CLI 登录复用打通；Gemini 走 AI Studio 免费 key 打通
- 待办：按架构方案搭 MVP 骨架；MCP-first + 轻量 TUI

## 命名

- 英文：**witan**（命令名、包名、仓库名）
- 中文：**稷下**（待定）
