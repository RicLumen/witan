# Witan 开发协作规范

## 1. 开始之前

阅读 [README](README.md)、[架构总览](docs/architecture/overview.md)、相关[协议规范](docs/README.md)与[评审台账](docs/reviews/status.md)。当前代码和明确的证据是事实来源，不依赖开发者私有机器目录。

开工前 `git fetch origin --tags`，检查工作区与远端 `dev`（集成分支）以及 `main`（发布分支），保留用户已有改动。每个云任务已有隔离环境，使用现有 checkout；除非用户要求，不另建 worktree。

## 2. 两人协作与分支

`dev` 是集成分支：功能、修复和文档从最新 `dev` 开分支，PR 合入 `dev`。`main` 是稳定/发布分支，只接受 PR 合并，禁止直接提交或直接 push 业务变更；产品 Tag 打在已进入 `main` 的提交上。开工时说明范围，避免两人改同一文件；P1、P2、P3 分别使用独立分支和提交/PR。

有版本分支时，功能/修复分支从 release/vX.Y 创建，完成后经 PR 合回版本分支，再经 PR 合回 `main`。没有版本分支、也不是往集成分支送变更时，才从更新后的 `main` 创建工作分支。日常集成走 `dev`。docs/chore 分支同样遵守 PR 审阅门槛，不把下一阶段混入已完成阶段。

同步已有本地 `dev` 或 `main` 采用 `git pull --ff-only`；合并冲突先检查来源，不通过重置或覆盖丢弃他人工作。涉及别人维护的模块应说明改动理由。

## 3. Commit 与范围

使用 Conventional Commits：feat、fix、docs、build、refactor、test。一个提交只做一件事；GPT Review 发现后的修复与评审报告分开提交，保持可追溯。dist 更新继续按现有规则进入提交。

治理改动不改变 CLI/MCP 默认协议、v1/v2 行为、Provider 策略或历史 Tag。版本、锁文件、CI 和脚本维护应明确列入独立任务的范围，不混进纯文档 PR。

## 4. Spec 工作方式

大改动（新协议、新 Provider、新阶段）先写 Spec，包含目标、范围、非目标、设计和验收标准；对齐后再实现。协议放在 docs/protocols，架构放在 docs/architecture，使用说明放在 docs/guides，避免多处重复维护互相冲突的事实。

实现必须忠于约定；发现偏离先说明并更新 Spec。小修、文案或回归补充可直接执行相应质量门。历史设计要求不自动等于当前已验证实现，差异必须记录。

新功能的完整动作清单（分支命名、代码/文档放哪里、质量门、PR）见[新功能脚手架清单](docs/development/new-feature.md)，AI 照着做。

## 5. 质量门

在另一份干净检出的仓库根执行（npm ci 会清空该目录的 node_modules）：

```bash
npm ci
npm test -- --maxWorkers=2
./node_modules/.bin/tsc --noEmit
npm run test:types
npm run build
git diff --exit-code -- dist/
test -z "$(git ls-files --others --exclude-standard -- dist/)"
bash scripts/check-dist.sh
node scripts/test-mcp-client.mjs
git diff --check
```

重要改动需要 GPT Review，P1 严重度问题修复并复核后才能合并。新增运行逻辑要有能复现问题的回归测试；纯文档变化验证内容、链接和无行为差异，不为凑数量添加测试。

dist 被 Git 跟踪，构建产生的有效更新随对应源码提交。纯 Markdown 变化还应执行 `git diff --exit-code -- dist`。测试必须实际执行且统计有效，不能把零测试、跳过或历史通过数当作本轮结果。

已补齐可选平台锁文件条目，指定工具链的干净安装已验证；[只读 CI](.github/workflows/ci.yml)监听全部 `pull_request` 与全部分支 `push`（不限于 `main`）。除上面的安装、测试、`tsc --noEmit`、构建、dist 与 smoke 外，CI 还跑 `npm run test:types` 和 `scripts/check-dist.sh`，并在 `WITAN_REQUIRE_SANDBOX=1` 下跑测试：受限读沙箱探针失败即失败，不会记成跳过。新增源码或版本元数据时，先在工作分支构建并提交对应 dist，再用干净检出验证零产物差异。工具条件、完整 CLI 帮助检查及 mock/真实 E2E 的区别见[测试指南](docs/development/testing.md)。

## 6. Review 与任务书归档

流程为 Spec → 实现 → Review → 修复 → 复核，状态和证据各自记录。可通过可用的 Codex CLI 发起 GPT 复核；不要依赖某台机器私有的可执行文件路径。所选模型、基线、检查范围与命令应写入正式报告。

正式报告归档到 docs/reviews 下的 scope/阶段/轮次路径；最终 Review/Fix 任务书可归档至相应 briefs 目录。临时草稿与个人实验留在仓库外或本地忽略区域，不入库。已有归档不因新规则删除或改写。

原始问题编号保留，台账使用 scope 唯一 ID，例如 S1-R01、S2-R01、CV2-D-R01、CV2-I-R01。修复提交不自动等于 verified；引用历史复核时注明基线与局部范围。详细规则见[评审流程](docs/development/review-process.md)。

## 7. 协议与资源回归

- v1 是 src/deliberation 的冻结协议，v2 位于 src/consensus；修改一侧不顺便改另一侧。
- CLI、MCP、配置、Provider 或共享调度器变更，需要覆盖两协议相关回归。直接 CLI/MCP 默认 v1，Host 命令默认 v2；统一默认值需要单独契约与回归计划。
- Provider 明确工具能力和可用性，不把预检写成登录/生成配额保证。配额按入口实际调度范围说明，同账户别名使用 quota_group。
- 非法结构不能静默变成功；行动必须来自协议允许的结果。取消、进程树及资源释放要有明确所有权与错误报告。

## 8. 本地开发与配置

开发与完整回归固定验证 Node.js 24.19.0 / npm 11.9.0；锁定工具链的其他版本范围见[快速开始](docs/guides/quickstart.md)。包自身 `engines.node` 为 `>=22`。回归中的受控进程树测试还需要 Python 3 与 Linux/POSIX 能力。`npm run dev -- --help` 直接运行 TS 源码；`npm run build` 生成 dist，包命令入口仍为 dist/cli.js。

配置默认在 `~/.witan/config.yaml`，密钥采用环境变量，本地真实账户文件和密钥不入库。init 只是模板，CLI 订阅适配器不满足当前审议准入。见[快速开始](docs/guides/quickstart.md)、[配置](docs/guides/configuration.md)及[Provider 指南](docs/guides/providers.md)。

## 9. Tag 与发布边界

产品 Tag 在 main 上表示发布里程碑，例如 v0.1.0、v0.2.0、v0.3.0、v0.3.1；不修改或重打历史 Tag。产品版本、协议 v1/v2、设计修订和 Review 轮次分别维护。

package.json.version 是当前产品版本的单一来源，CLI/MCP 从它读取，lock 与 dist 同步。当前版本值由负责人确认，发布记录（日期、Tag 与 GitHub Release）见 [CHANGELOG](CHANGELOG.md)。按[发布流程](docs/development/release-process.md)、[CHANGELOG](CHANGELOG.md)和 [PR 模板](.github/pull_request_template.md)准备证据；CI 通过不构成发布授权，不自动推送、打 Tag 或创建 Release。
