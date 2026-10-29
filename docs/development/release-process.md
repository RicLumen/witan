# 产品版本与发布流程

package.json.version 是当前产品版本的单一来源；CLI `--version` 与 MCP `initialize.serverInfo.version` 读取它。
package-lock.json 的顶层及根包版本必须同步，dist 继续被跟踪。协议 v1/v2、Spec 修订和 Review 轮次独立编号。
当前版本为负责人确认的值（以 package.json 为准，定稿见 [CHANGELOG](../../CHANGELOG.md) 的最新发布条目）；Tag 与 GitHub Release 按第 4 节在发布授权后创建。

## 1. 准备候选版本与变更

发布候选从最新 `main` 创建独立分支。日常功能与修复的集成在 `dev`，晋升到 `main` 之后才走本节。确认工作区干净、相关缺陷范围和 [Review 台账](../reviews/status.md)。负责人确认 SemVer 值；任何版本变更均在 PR 中审阅。
保持现有依赖范围；锁文件修复须在无 node_modules 的目录中生成，逐项检查依赖版本漂移。

如需修改版本，在分支执行（以负责人确认的值替换变量）：

```bash
npm version "$release_version" --no-git-tag-version --ignore-scripts
npm run build
```

该命令同步 package/lock，不创建 Tag。检查生成的 dist 与源码一起提交；更新 CHANGELOG 的 Unreleased 条目，只写实际完成的行为与验证范围。

## 2. 在干净检出验收

使用 Node.js **24.19.0**、npm **11.9.0**，以及 Python 3/Linux。包自身 `engines.node` 为 `>=22`，24.19.0 满足该声明。不要对有未保存本地依赖的日常 checkout 盲目执行 npm ci。
在候选提交的另一份干净 checkout 中运行：

```bash
node --version
npm --version
python3 --version
npm ci
npm test -- --maxWorkers=2
npx tsc --noEmit
npm run test:types
npm run build
git diff --exit-code -- dist/
test -z "$(git ls-files --others --exclude-standard -- dist/)"
bash scripts/check-dist.sh
node dist/cli.js --help
node dist/cli.js deliberate --help
node dist/cli.js mcp --help
node scripts/test-mcp-client.mjs
git diff --check
```

smoke 同时断言 package/CLI/MCP 版本、默认 v1、schema、预期 mock partial，并清理进程和临时文件。另从仓库之外的 cwd 运行该脚本的绝对路径，证明入口可移植；绝对路径由当前 checkout 推导，不能写死某台机器目录。
全程无真实模型或 API Key。普通 mock partial 不等于真实 E2E 成功；历史失败和 71 项状态不因治理测试通过而升级。

## 3. PR Review 与 main 的 CI

使用 [PR 模板](../../.github/pull_request_template.md)，附工具版本、安装/测试日志、锁文件漂移说明、版本断言、dist 差异和风险/回退方式。
完成独立 Review，修复与报告分开提交，重要问题复核后再合并。不可跳过 [CI](../../.github/workflows/ci.yml) 的失败步骤或自动提交产物来掩盖偏差。

工作流监听全部 `pull_request` 和全部分支 `push`（不限于 main），只申请 contents:read；不使用模型密钥。官方 checkout/setup-node v7 固定到已核对的 SHA，要求 runner ≥2.327.1；使用 GitHub-hosted ubuntu-latest。测试步骤设置 `WITAN_REQUIRE_SANDBOX=1`：先放开非特权 user namespace，沙箱探针失败则该步失败，而不是跳过受限读套件。准备脚本不依赖 GNU coreutils，默认的 rust-coreutils 即可。类型门包括 `npx tsc --noEmit` 与 `npm run test:types`；产物门是 `scripts/check-dist.sh`（对照一份全新 tsc 输出，再核对已跟踪的 dist）。
Node/npm 固定为上面的版本。升级 Action 或工具链应单独检查兼容性，更新证据。
新增 workflow 不等于已设置 branch protection；规则由仓库所有者另行决定。

合并后核对目标 main SHA，要求该 SHA 的 CI 实际成功并记录 Run URL。只在本地跑命令不能称为 GitHub CI 已绿灯。
负责人再次确认拟发布版本；若与候选值不一致，或 CHANGELOG 尚需定稿，另开 PR 同步 package/lock/dist/CHANGELOG，再等待更新后的 main CI，不能直接改 main。

## 4. 人工批准并发布

只有收到明确发布授权后，操作者才对审核过且 CI 成功的 main 提交创建新的签注 Tag（`git tag -a`，有签名规范时采用签名 Tag），推送该 Tag，并人工创建 GitHub Release。
将 Unreleased 中本次内容定稿为对应版本，使用真实发布日期和实际 Release URL；需要改文件时先走 PR。
检查 Tag 目标 SHA、源码快照、package/lock、dist CLI/MCP 版本、Release notes 一致；记录实际发布结果。Tag 存在不自动表示 GitHub Release 或 npm 包已发布。

历史 `v0.1.0`～`v0.3.1` 不移动、不覆盖。npm publish 不属于本流程的自动动作；如未来要求公开分发，单独确认许可证文件、敏感信息与依赖审计。

## 停止与回退

- 安装、测试、类型、构建、产物、版本或 CI 任一失败，停止发布，保留失败日志并修复，不带病打 Tag。
- 无真实 CI Run、Review 未完成或发布授权缺失时，停在本地提交/候选 PR。
- 合并前可撤销候选分支上的相应提交；合并后用独立 revert PR，跑同一质量门，不重写 main。
- 已发布版本出错时保留原 Tag 与记录，说明缺陷并准备新的补丁版本；不要改写历史来假装成功。
