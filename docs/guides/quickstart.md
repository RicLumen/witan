---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b, existing installed dependencies
---

# 本地启动与离线验证

## 1. 检查前置条件

开发与完整回归推荐使用 Node.js 24 LTS；依赖采用 npm。本次云环境验证使用 Node.js 24.19.0、npm 11.9.0、Python 3.12.14。完整回归中受控进程树测试还需要 Python 3 和 Linux/POSIX 能力。

锁定的 Vite 7.3.1 与 Vitest 4.0.18 的 `engines.node` 交集为 `^20.19.0 || ^22.12.0 || >=24.0.0`。该范围来自依赖声明；除上述 Node 24.19.0 外，本轮未逐一运行其他版本，不能把它简写为“Node.js ≥20”。本节说明开发和测试工具链要求，不据此另行声明 CLI 的最低运行版本。

**干净环境安装仍有阻塞**：当前 `package-lock.json` 缺少部分可选平台依赖条目，原生 `npm ci` 曾失败。本次复用已准备的依赖，不能声称新机器已经验证一键安装成功。修复锁文件属于 P3 或独立工程任务；不要为了 P2 更新依赖或删除锁文件。

标准依赖安装命令是 `npm ci`；若遇到上述缺项错误，保留输出并处理安装前置条件。后面的命令以仓库根已有可用 `node_modules` 为前提。云环境现有安装副本的处理范围见[验证记录](../../validation/README.md)。

## 2. 构建与查看入口

```bash
npm run build
node dist/cli.js --help
node dist/cli.js deliberate --help
node dist/cli.js mcp --help
```

源码开发可用 `npm run dev -- --help`。`dist/` 继续被 Git 跟踪，构建后的变化需正常检查并随相应源码提交；当前仅修改文档时不应产生新的 dist 差异。

## 3. 不用账户的 mock 检查

以下配置只写入新建临时目录，不读取或覆盖真实用户配置：

```bash
witan_smoke_dir=$(mktemp -d)
cat > "$witan_smoke_dir/config.yaml" <<'YAML'
version: 1
participants:
  m1: { transport: mock }
  m2: { transport: mock }
roles:
  deliberators: [m1, m2]
  decider: m1
  summarizer: m1
  verifier: m2
deliberation: { max_rounds: 1 }
YAML
node dist/cli.js doctor -c "$witan_smoke_dir/config.yaml"
node dist/cli.js deliberate "检查合议调用链" --protocol v1 \
  -c "$witan_smoke_dir/config.yaml" -o "$witan_smoke_dir/result.json"
```

两个 mock 预检应为 OK。普通 mock 返回固定文本，后处理缺少结构化 JSON，故预期结果是 **partial、5 次生成调用、明确 parseErrors、空 actionItems**。这是预期的降级路径；协议成功路径由带脚本化结构回复的现有测试覆盖。不要将它标作真实 API E2E 成功。

## 接入真实 Provider

`node dist/cli.js init` 在默认用户配置位置生成起始 YAML；已有文件时保留原文件。起始配置只是模板：其中 CLI 角色不能通过当前零工具审议准入，默认模型也未替用户验证。使用前按[配置指南](configuration.md)和[Provider 矩阵](providers.md)配置可用 API transport、模型和环境变量。

CLI 用 `--protocol v1|v2` 显式选协议；不传时仍为 v1。MCP 启动和 Host 侧安装见 [MCP 集成](mcp-integration.md)，研发质量门见[测试指南](../development/testing.md)。
