# Witan 开发协作规范（CONTRIBUTING）

两人协作，先立规矩。这份文档是强制的——看不懂就问，问完再动手。

## 0. 先读什么

- `README.md`：产品定位与核心原则（模型无关、协议中立、优雅降级……）
- [v2 合议协议设计](docs/protocols/consensus-v2.md)：Host `/deliberate` 命令默认 v2；直接 CLI/MCP 默认 v1
- `~/workspace/docs/project-brief.md` / `~/workspace/docs/architecture-plan.md`：项目全景（在小do 的机器上，不在仓库里）

## 1. 分支规范（硬性）

```
main                        ← 稳定分支，永远可发布，禁止直接提交
 ├─ release/v0.4            ← 版本分支，从 main 开；一个版本一条
 │   ├─ feature/xxx         ← 功能分支，从版本分支开
 │   └─ bugfix/xxx          ← 修复分支，从版本分支开
 └─ feature/xxx             ← 没有开着的版本分支时，可直接从 main 开
```

- 版本完成后：`feature/*` → `release/vX.Y` → `main`，在 main 上打 tag。
- `main` 只接受 merge，不接受直接 push 代码。

## 2. Commit 规范

Conventional Commits，一个 commit 只做一件事：

- `feat(...)`：新功能
- `fix(...)`：修 bug
- `docs(...)`：文档 / review 报告
- `build(...)`：构建产物（dist）
- `refactor(...)` / `test(...)`：按字面

**GPT review 修复必须单独一个 commit**，review 报告本身也要进仓库（可追溯）。
例：`fix(consensus): close R2 round-3 bugs` + `docs: R3/R4 review reports`。

## 3. 质量门（合并前必须全部满足）

1. `npx vitest run` 全量通过（新增逻辑必须带回归测试，复现步骤即用例）
2. `./node_modules/.bin/tsc --noEmit` 零错误
3. `npm run build` 更新 `dist/`（dist 是跟踪的，构建产物一起提交）
4. **GPT review 是质量门**：重要改动走一轮 GPT 评审（见 §4），P1 修完才能合

## 4. GPT 评审流程

1. 在仓库根写 `review-brief-<topic>.md`（评审任务书：范围、基线、验收标准）
2. 跑 GPT（`~/workspace/bin/codex exec --model gpt-6.1-sol -c model_reasoning_effort="max"`），报告按 scope 和轮次归档到 `docs/reviews/<scope>/round-<NN>.md`（见[评审导航](docs/reviews/README.md)）
3. 按报告修：小问题直接修；**如果复核后还有问题，允许让 GPT 直接改代码**（Riclumen 已授权）
4. 修完重新跑质量门（§3），必要时再来一轮复核
5. 任务书（`review-brief-*.md`、`fix-brief-*.md`）是过程草稿，**不进仓库**，留在本地即可

## 5. Tag 规范

- milestone tag 打在 `main` 上：`v0.1.0`（slice1）、`v0.2.0`（slice2 MCP）、`v0.3.0`（v2 协议）、`v0.3.1`（补丁）
- 格式 `vX.Y.Z`，打完 push tag。

## 6. 代码层面的约定

- **v1 和 v2 协议共存**：`src/deliberation/` 是 v1（已冻结），`src/consensus/` 是 v2。
  改 v2 别动 v1，反之亦然；共享文件（`src/cli.ts`、`src/config/`、`src/mcp/`）改动要两边回归。
- **Provider 必须声明可用性**：认证方式、是否可用、配额水位；不能假设永远在线。
- **配额按实际请求计量**：SDK 隐藏重试、并发预约都要进账本（见 R06 教训），同账户别名共用配额组。
- **进程树必须收干净**：spawn 用进程组，kill 杀整组，shutdown 要取消业务 job（见 R10/R03 教训）。
- **非法输入不能静默变成功**：结构化输出缺字段/类型错，必须报解析错误并影响整体状态（见 R08/R20 教训）。
- 完整血泪史见[历史评审索引](docs/reviews/README.md)，动手前先翻。

## 7. 本地开发环境

- Node.js ≥ 20（推荐 LTS）。`npm install` 装依赖，`npm run build` 编译到 `dist/`，`npm test` 跑测试。
- 本地跑：`npm run dev -- deliberate "你的问题"`（tsx 直接跑 TS 源码，免编译）。
- 全局用：`npm run build && npm link`，之后直接 `witan deliberate ...`。
- 配置在 `~/.witan/config.yaml`（participants / roles / quota），仓库里**不要**放任何真实 key。
- API key 走环境变量或本地配置文件；免费层输入可能被厂商用于产品改进，别把未发表的研究想法喂进去。
- `dist/` 是跟踪的：改完代码记得 `npm run build` 并一起提交。

## 9. Spec 工作方式（硬性）

AI coding 不写 spec 就是在赌运气。大改动（新协议、新 provider、新阶段）必须先写 spec 再动手：

1. 在 `docs/` 写 `<topic>.md`，包含：**目标、范围、非目标、设计、验收标准**。
   范例：[v2 合议协议设计](docs/protocols/consensus-v2.md)（六阶段协议就是这么走过来的）。
2. Spec 先对齐（两人或 GPT 评审都行），再写代码。实现必须忠于 spec，偏离了先改 spec。
3. 小修小补（bugfix、文案、测试补充）不用写 spec，直接走 §3 质量门。

## 8. 协作礼仪

- 开工前 `git pull`，认领工作先说一声，避免同文件冲突。
- 大改动（新协议、新 provider）先写设计 doc 进 `docs/`，两人对齐再动手。
- 有疑问直接问，别猜；改了别人的代码，commit message 里写清楚为什么。
