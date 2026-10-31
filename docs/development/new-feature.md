---
type: guide
status: draft
owner: Riclumen
last_verified_at: 2026-10-19
applies_to: release/v0.4
---

# 新功能脚手架清单

给 AI（和人）看的新功能标准动作。按顺序做，不要跳步，不要发明新位置。

## 0. 三问（动手前）

1. 这是新功能还是修 bug？修 bug 直接改现有文件；新功能走下面全套。
2. 代码该放哪？先查 [组件与实现入口](../architecture/components.md) 的表，找不到位置就问，**不要自己发明新的顶层目录**。
3. 分支从哪开？日常集成从最新 `dev` 开，PR 合回 `dev`。有版本分支时从 `release/vX.Y` 开。发布候选从 `main` 开。

## 1. 写 Spec

大改动先写 spec，含**目标 / 范围 / 非目标 / 设计 / 验收标准**，对齐后再动手。

| Spec 类型 | 放哪里 |
| --- | --- |
| 新协议 | `docs/protocols/<协议名>.md` |
| 架构变更 | `docs/architecture/<主题>.md` |
| 用户可见行为 | `docs/guides/<主题>.md` |

## 2. 开分支

命名：`feature/<短横线小写>`，例如 `feature/witan-models`、`feature/provider-presets`。
分支类型前缀：`feature/` 新功能，`bugfix/` 修 bug，`docs/` 纯文档，`chore/` 构建/CI/杂项。

## 3. 代码放哪里

| 新东西 | 放哪里 | 参考 |
| --- | --- | --- |
| 新协议 | `src/<协议名>/`（`types.ts` 类型、`prompts.ts` 材料、`host.ts` 计算、`protocol.ts` 编排） | `src/consensus/` |
| 新 provider transport | `src/providers/<类型>/`，并在 `factory.ts` 注册 | `src/providers/api/` |
| 新 CLI 命令 | `src/cli.ts` 加命令；host 集成材料放 `commands/` | `commands/deliberate.md` |
| 新 MCP 工具 | `src/mcp/server.ts` 分发 + `src/mcp/jobs.ts` 实现 | — |
| 共享工具函数 | `src/utils/` | — |
| 测试 | 与源码同目录，`<name>.test.ts` | `src/consensus/` 下各测试 |

**禁区**：v1（`src/deliberation/`）与 v2（`src/consensus/`）都继续维护；改一侧不顺便改另一侧。`dist/` 只由 `npm run build` 生成，手工不改。

## 4. 文档放哪里

| 文档 | 放哪里 |
| --- | --- |
| 用户指南/配置说明 | `docs/guides/` |
| 协议/架构说明 | `docs/protocols/` / `docs/architecture/` |
| 评审报告 | `docs/reviews/<scope>/`（设计/实现分开，轮次编号） |
| 评审任务书 | `docs/reviews/<scope>/briefs/` |
| 变更记录 | `CHANGELOG.md` 的 `[Unreleased]` 下记一条 |
| 范围变化 | 同步更新 `ROADMAP.md` |

临时草稿、个人实验不入库。

## 5. 质量门

按 [CONTRIBUTING §5](../../CONTRIBUTING.md) 的命令清单在干净检出里跑一遍：
`npm ci` → `npm test` → `tsc --noEmit` → `npm run build` → dist 一致性 → MCP smoke。
重要改动（协议/调度/安全相关）需要 GPT Review，P1 修完并复核才能合。

## 6. 提 PR

用 PR 模板，关联 issue，正文写清楚：做了什么、spec 链接、测试证据。合入版本分支后再经 PR 合回 main。
