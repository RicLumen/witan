# Witan 路线图

> 状态：v0.3.1（2026-10-19）。合议协议 v1/v2、MCP `deliberate` 工具、`/deliberate` 手动触发命令已上线；slice1/2 全部评审闭环。
> 本文档是规划，不是承诺。顺序和 scope 由 Riclumen 拍板，改了就更新这里。

## 已锁定的产品决策

- **触发方式**：只有用户通过命令（如 `/deliberate`）主动发起才开会。不自动触发，不需要触发清单。
- **产品形态**：witan 是多模型接入工具（deliberation 能力），用户在 host（如 Codex）里对话，不在 witan 里对话。看图、动手等能力取决于 host，witan 自身不需要会话式 GUI。本地软件的职责：安装、配置 provider、模型发现、多选参与者；MCP server 是 host 调用的主入口。
- **心智模型**：老板与智囊团。Host（老板）写简报、召集开会、拍板、亲自执行；智囊团只出主意，不碰执行权。Host 不下场发言、不参与投票（见下）。
- **权力制衡**：host 写简报（框架权）、组装匿名材料、按确定规则计分、decider 终选（受约束：不能复活自稿、推翻超级多数需新阻断证据）、唯一执行。任何共识等级要求至少一个非作者 accept，A=0 永不授予共识。
- **Provider 策略**：原生直连优先（API key、CLI 订阅登录）；本地网关适配（magpie/cc-switch 的 `127.0.0.1:3425`）是 backlog，等原生做扎实后再加。网关只是多一种 transport 预设，不是一等公民。

## 下一阶段（建议顺序）

1. **`witan models` 模型发现 + 多选参与者** —— 登录/API 配好后列出每家可用模型，多选参会（对标 cc-switch 的模型列表体验）。本地软件本体的核心 UX。
2. **Provider preset 目录** —— endpoint/key/model 三元组预设，加新供应商不用手写 YAML。与 1 配套。
3. **Executor 进程运行器** —— 补上"合议→拍板→执行"闭环的最后一块。
4. **Stage machine 持久化** —— 提问→设计→执行→诊断的循环状态落盘。工程量大。
5. **HIL 交接清单** —— host 到不了的环境（如 COMSOL）用人机交接结构化清单。等 dogfooding 时再做。
6. **网关适配预设** —— backlog。已验证可行（magpie 网关暴露 `codex/<model>` 等订阅模型），原生扎实后加。

每一项开工前先写 spec（见 CONTRIBUTING §9），对齐后再动手。

## 长远任务

- **v2 架构级限制**（[实现评审](docs/reviews/consensus-v2/implementation/round-01.md)里有编号和验收标准，后续复核见[评审索引](docs/reviews/README.md)；边界独立，适合上手）：
  - L1 真实 token 计量（R-01）：精确到每次尝试 + 强制输出上限 + 关 SDK 隐藏重试
  - L2 可重放审计账本（R-19）：事件数据不可变、全链路可重放
  - R-05 / R-07 / R-14 / R-16，P2 的 R-03 / R-24
- **开源发布** → README 按展示向重写（hero 价值主张 → 痛点 → 3 步 quick start → 特性）。

## 建议分工

- 新成员：先拿 L1/L2 这类验收标准明确、边界独立的任务，不用吃透整个架构就能开工。
- Riclumen：产品决策（上面的"已锁定"里没写的部分）+ 架构评审，延续 GPT review 质量门。
