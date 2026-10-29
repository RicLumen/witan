---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: P3-R2 based on main b85664e, Node 24.19.0 / npm 11.9.0
---

# 本地启动与离线验证

## 1. 检查前置条件

开发与完整回归推荐使用 Node.js 24 LTS；依赖采用 npm。本次云环境验证使用 Node.js 24.19.0、npm 11.9.0、Python 3.12.14。完整回归中受控进程树测试还需要 Python 3 和 Linux/POSIX 能力。

锁定的 Vite 7.3.1 与 Vitest 4.0.18 的 `engines.node` 交集为 `^20.19.0 || ^22.12.0 || >=24.0.0`。该范围来自依赖声明；除上述 Node 24.19.0 外，本轮未逐一运行其他版本，不能把它简写为“Node.js ≥20”。本节说明开发和测试工具链要求。包自身的安装声明是 `package.json` 的 `engines.node: >=22`（运行时需要 `AbortSignal.any`）；它不等于上面的 Vitest 交集，也不代替已验证工具链 Node 24.19.0 / npm 11.9.0。

P3 使用 npm 补齐 49 个可选平台锁文件条目，没有改变已有依赖版本。在干净检出、无既有 node_modules 的目录中，使用 **Node 24.19.0 / npm 11.9.0** 运行：

```bash
node --version
npm --version
npm ci
```

npm ci 会移除该目录的 node_modules；保留锁文件，不用 npm install 或跳过 optional 来代替验收。若安装失败，保留真实错误并核对工具链、registry 和网络。原始失败与修复范围见[验证记录](../../validation/README.md)。

## 2. 构建与查看入口

```bash
npm run build
node dist/cli.js --help
node dist/cli.js deliberate --help
node dist/cli.js mcp --help
node dist/cli.js --version
node scripts/test-mcp-client.mjs
```

最后一项目前仅支持 Linux（需要 procfs），只使用 mock，检查 package/CLI/MCP 版本一致、默认 v1 和预期 partial。脚本可跨工作目录运行；请求限时 3 秒、主体总期限 20 秒，清理另有最多 2.5 秒期限。版本预检和 MCP 各使用独立进程组，EOF → SIGTERM → SIGKILL 有界回收同组后代；不承诺回收主动 setsid 脱离的进程。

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

`node dist/cli.js init` 在默认用户配置位置生成起始 YAML；已有文件时保留原文件。起始配置只是模板：其中的 codex-cli 角色没有受限读 binding，不能进入审议，默认模型也未替用户验证。使用前按[配置指南](configuration.md)和[Provider 矩阵](providers.md)配置可用 API transport、模型和环境变量。

CLI 用 `--protocol v1|v2` 显式选协议；不传时仍为 v1。MCP 启动和 Host 侧安装见 [MCP 集成](mcp-integration.md)，研发质量门见[测试指南](../development/testing.md)。
